package com.provian.wallet

/*
 * TODO: Migrate from GoogleSignIn API to Credential Manager.
 *
 * GoogleSignInClient is in the deprecation path. The recommended replacement
 * is androidx.credentials.CredentialManager with GetGoogleIdOption. This
 * migration should happen in the next Android dependency update cycle.
 *
 * Migration guide: https://developer.android.com/training/sign-in/credential-manager
 *
 * Not blocking for launch; current code is functional and supported.
 */

import android.app.Activity
import android.content.Intent
import android.util.Log
import com.facebook.react.bridge.*
import com.google.android.gms.auth.api.signin.GoogleSignIn
import com.google.android.gms.auth.api.signin.GoogleSignInAccount
import com.google.android.gms.auth.api.signin.GoogleSignInOptions
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.Scope
import com.google.api.client.googleapis.extensions.android.gms.auth.GoogleAccountCredential
import com.google.api.client.googleapis.extensions.android.gms.auth.GoogleAuthIOException
import com.google.api.client.googleapis.extensions.android.gms.auth.UserRecoverableAuthIOException
import com.google.api.client.http.ByteArrayContent
import com.google.api.client.http.javanet.NetHttpTransport
import com.google.api.client.json.gson.GsonFactory
import com.google.api.services.drive.Drive
import com.google.api.services.drive.DriveScopes
import com.google.api.services.drive.model.File
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors

/**
 * Native Google Drive appDataFolder module for Provian Wallet.
 *
 * Stores encrypted backup blobs (already AES-256-GCM encrypted by the JS
 * layer, never plaintext) as hidden files in the user's Google Drive
 * appDataFolder. The appDataFolder is invisible in the Drive UI; only
 * the Provian app can list/read/delete these files.
 *
 * Why this instead of Block Store: Block Store only restores during the
 * Android OS setup wizard. Drive appDataFolder is accessible anytime the
 * user is signed into the right Google account, which matches how every
 * competing wallet (Coinbase, etc.) handles Android cloud backup.
 *
 * Methods mirror the iOS ProvianCloudKeychainSync Swift surface so the JS
 * wrapper is platform-agnostic.
 */
class ProvianCloudKeychainSyncModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext), ActivityEventListener {

    companion object {
        private const val TAG = "ProvianKeychain"
        private const val FILE_PREFIX = "provian_backup_"
        private const val FILE_SUFFIX = ".enc"
        private const val MIME_TYPE = "application/octet-stream"
        private const val REQ_SIGN_IN = 9001
        private const val APP_DATA_SPACE = "appDataFolder"
        private const val APP_NAME = "Provian"
    }

    private val executor = Executors.newSingleThreadExecutor()

    // Key derivation runs on its own thread so a backup's scrypt never queues behind Drive I/O.
    private val kdfExecutor = Executors.newSingleThreadExecutor()

    /**
     * State for a pending sign-in initiated by a JS call. When the user
     * completes (or cancels) the Google sign-in intent, onActivityResult
     * consults these slots to retry the original operation with the newly
     * signed-in account, or to reject the original promise.
     */
    private data class PendingSignIn(
        val promise: Promise,
        val retry: () -> Unit,
    )
    @Volatile private var pendingSignIn: PendingSignIn? = null

    init {
        reactContext.addActivityEventListener(this)
    }

    override fun getName(): String = "ProvianCloudKeychainSync"

    // ─── Drive client ──────────────────────────────────────────────────────

    private val driveScope = Scope(DriveScopes.DRIVE_APPDATA)

    private fun signInOptions(): GoogleSignInOptions =
        GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
            .requestEmail()
            .requestScopes(driveScope)
            .build()

    /**
     * The signed-in Google account, only when it has granted Provian its Drive app folder. An
     * account that signed in without the Drive scope (or whose grant was removed) counts as not
     * signed in, so the next sign-in asks for the scope again.
     */
    private fun driveAccount(): GoogleSignInAccount? {
        val account = GoogleSignIn.getLastSignedInAccount(reactContext) ?: return null
        return if (GoogleSignIn.hasPermissions(account, driveScope)) account else null
    }

    /**
     * Build a Drive client for the currently signed-in account. Returns null
     * if no account is signed in with the Drive scope; callers fall through to requestSignIn().
     */
    private fun getDriveService(): Drive? {
        val account = driveAccount() ?: return null
        val credential = GoogleAccountCredential.usingOAuth2(
            reactContext,
            listOf(DriveScopes.DRIVE_APPDATA),
        )
        credential.selectedAccount = account.account
        // NetHttpTransport replaces the deprecated AndroidHttp.newCompatibleTransport().
        // On modern Android (minSdk 21+) NetHttpTransport is the supported choice.
        return Drive.Builder(
            NetHttpTransport(),
            GsonFactory.getDefaultInstance(),
            credential,
        )
            .setApplicationName(APP_NAME)
            .build()
    }

    /**
     * Launch the Google sign-in intent for the drive.appdata scope. When the
     * user completes sign-in, onActivityResult invokes retry() with the new
     * account in place. If no activity is available, rejects the promise.
     */
    private fun requestSignIn(promise: Promise, retry: () -> Unit) {
        val activity = reactApplicationContext.currentActivity
        if (activity == null) {
            promise.reject("NO_ACTIVITY", "Cannot show Google sign-in: no current activity")
            return
        }
        // The sign-in screen is an Activity: start it on the main thread whichever thread asked.
        activity.runOnUiThread {
            val client = GoogleSignIn.getClient(activity, signInOptions())
            // A second request while one is open would orphan the first promise: refuse it instead.
            pendingSignIn?.let { it.promise.reject("SIGN_IN_SUPERSEDED", "Another Google sign-in started") }
            pendingSignIn = PendingSignIn(promise, retry)
            activity.startActivityForResult(client.signInIntent, REQ_SIGN_IN)
        }
    }

    /**
     * A Drive call refused because Google needs the person again (the Drive grant was removed in
     * their Google account, or the token can no longer be refreshed). Never "no backup": the
     * caller is told to sign in again, and chooseAccount() asks Google for the grant afresh.
     */
    private fun isAuthFailure(e: Throwable): Boolean =
        e is UserRecoverableAuthIOException || e is GoogleAuthIOException ||
            (e.cause?.let { it is UserRecoverableAuthIOException || it is GoogleAuthIOException } ?: false)

    private fun rejectDrive(promise: Promise, code: String, what: String, e: Exception) {
        if (isAuthFailure(e)) {
            promise.reject("AUTH_REQUIRED", "Google Drive access must be granted again: sign in to Google Drive again", e)
        } else {
            promise.reject(code, what + ": " + e.message, e)
        }
    }

    override fun onActivityResult(
        activity: Activity,
        requestCode: Int,
        resultCode: Int,
        data: Intent?,
    ) {
        if (requestCode != REQ_SIGN_IN) return
        val pending = pendingSignIn ?: return
        pendingSignIn = null
        try {
            val account = GoogleSignIn.getSignedInAccountFromIntent(data).getResult(ApiException::class.java)
            if (account == null || !GoogleSignIn.hasPermissions(account, driveScope)) {
                // Signed in, but the Drive app folder was not granted on the consent screen.
                pending.promise.reject("DRIVE_SCOPE_DENIED", "Google Drive access was not granted")
                return
            }
            // Sign-in succeeded; retry the original operation on the background thread.
            executor.execute(pending.retry)
        } catch (e: ApiException) {
            Log.w(TAG, "Google sign-in failed: statusCode=" + e.statusCode, e)
            pending.promise.reject(
                "SIGN_IN_FAILED",
                "Google sign-in failed (status " + e.statusCode + ")",
                e,
            )
        }
    }

    override fun onNewIntent(intent: Intent) { /* unused */ }

    // ─── Drive operations ──────────────────────────────────────────────────

    /** Enumerate every backup key; paginated so concurrent phones' manifests remain discoverable. */
    @ReactMethod
    fun listKeys(promise: Promise) {
        executor.execute {
            try {
                val drive = getDriveService() ?: throw IllegalStateException("Google Drive not signed in")
                val keys = linkedSetOf<String>()
                var token: String? = null
                do {
                    val page = drive.files().list()
                        .setSpaces(APP_DATA_SPACE)
                        .setQ("trashed = false")
                        .setFields("nextPageToken, files(name)")
                        .setPageSize(1000)
                        .setPageToken(token)
                        .execute()
                    for (file in page.files.orEmpty()) {
                        val name = file.name ?: continue
                        if (name.startsWith(FILE_PREFIX) && name.endsWith(FILE_SUFFIX)) {
                            keys.add(name.removePrefix(FILE_PREFIX).removeSuffix(FILE_SUFFIX))
                        }
                    }
                    token = page.nextPageToken
                } while (token != null)
                val result = Arguments.createArray()
                keys.forEach { result.pushString(it) }
                promise.resolve(result)
            } catch (e: Exception) {
                rejectDrive(promise, "LIST_ERROR", "Drive list failed", e)
            }
        }
    }

    private fun fileName(key: String): String = FILE_PREFIX + key + FILE_SUFFIX

    private fun findFileId(drive: Drive, name: String): String? {
        // Escape single quotes in the file name for the Drive query DSL.
        val escaped = name.replace("'", "\\'")
        val result = drive.files().list()
            .setSpaces(APP_DATA_SPACE)
            .setQ("name = '" + escaped + "' and trashed = false")
            .setFields("files(id, name)")
            .setPageSize(10)
            .execute()
        return result.files?.firstOrNull()?.id
    }

    private fun storeInternal(key: String, value: String, promise: Promise) {
        try {
            val drive = getDriveService()
            if (drive == null) {
                // A scheduled proof upload can lose its Drive session after preflight.
                // Leave its generation queued. Only an explicit action may reconnect.
                if (key.startsWith("pe_")) {
                    promise.reject("AUTH_REQUIRED", "Sign in to Google Drive again to back up proofs")
                    return
                }
                requestSignIn(promise) { storeInternal(key, value, promise) }
                return
            }
            val name = fileName(key)
            val existing = findFileId(drive, name)
            val content = ByteArrayContent(MIME_TYPE, value.toByteArray(Charsets.UTF_8))

            if (existing != null) {
                drive.files().update(existing, null, content).execute()
            } else {
                val metadata = File().setName(name).setParents(listOf(APP_DATA_SPACE))
                drive.files().create(metadata, content).setFields("id").execute()
            }
            promise.resolve(true)
        } catch (e: Exception) {
            Log.w(TAG, "Drive store failed", e)
            rejectDrive(promise, "STORE_ERROR", "Drive store failed", e)
        }
    }

    private fun retrieveInternal(key: String, promise: Promise) {
        try {
            val drive = getDriveService()
            if (drive == null) {
                // No account; this is semantically "no backup" for the caller.
                // Recovery callers should invoke signIn() first to give the user
                // a chance to authenticate.
                promise.resolve(null)
                return
            }
            val name = fileName(key)
            val id = findFileId(drive, name)
            if (id == null) {
                promise.resolve(null)
                return
            }
            val out = ByteArrayOutputStream()
            drive.files().get(id).executeMediaAndDownloadTo(out)
            promise.resolve(String(out.toByteArray(), Charsets.UTF_8))
        } catch (e: Exception) {
            Log.w(TAG, "Drive retrieve failed", e)
            rejectDrive(promise, "READ_ERROR", "Drive retrieve failed", e)
        }
    }

    private fun deleteInternal(key: String, promise: Promise) {
        try {
            val drive = getDriveService()
            if (drive == null) {
                // Nothing to delete; treat as success so callers can always
                // issue delete without branching on sign-in state.
                promise.resolve(true)
                return
            }
            val name = fileName(key)
            val id = findFileId(drive, name)
            if (id != null) {
                drive.files().delete(id).execute()
            }
            promise.resolve(true)
        } catch (e: Exception) {
            Log.w(TAG, "Drive delete failed", e)
            rejectDrive(promise, "DELETE_ERROR", "Drive delete failed", e)
        }
    }

    // ─── Public API (mirrors iOS Swift surface) ────────────────────────────

    @ReactMethod
    fun store(key: String, value: String, promise: Promise) {
        executor.execute { storeInternal(key, value, promise) }
    }

    @ReactMethod
    fun retrieve(key: String, promise: Promise) {
        executor.execute { retrieveInternal(key, promise) }
    }

    @ReactMethod
    fun storeWithSync(key: String, value: String, promise: Promise) {
        store(key, value, promise)
    }

    @ReactMethod
    fun readSyncedItem(key: String, promise: Promise) {
        retrieve(key, promise)
    }

    @ReactMethod
    fun deleteSyncedItem(key: String, promise: Promise) {
        executor.execute { deleteInternal(key, promise) }
    }

    /**
     * Post-write sanity check: confirm the file is retrievable. We deliberately
     * treat "retrieve returned non-null" as verified; true cross-device sync
     * verification requires a second device and is outside the scope of a
     * local-process check.
     */
    @ReactMethod
    fun verifySync(key: String, promise: Promise) {
        executor.execute {
            try {
                val drive = getDriveService()
                if (drive == null) {
                    promise.resolve(false)
                    return@execute
                }
                val id = findFileId(drive, fileName(key))
                promise.resolve(id != null)
            } catch (e: Exception) {
                Log.w(TAG, "Drive verifySync failed", e)
                promise.resolve(false)
            }
        }
    }

    /**
     * Whether the OS-level cloud path is reachable: Google Play Services is
     * available AND a Google account is signed in. The native Block Store
     * implementation used to check E2EE availability here; on Drive, a
     * signed-in account is the equivalent prerequisite.
     */
    @ReactMethod
    fun isSyncVerified(promise: Promise) {
        try {
            val gpsStatus = GoogleApiAvailability.getInstance()
                .isGooglePlayServicesAvailable(reactContext)
            if (gpsStatus != ConnectionResult.SUCCESS) {
                promise.resolve(false)
                return
            }
            promise.resolve(driveAccount() != null)
        } catch (e: Exception) {
            Log.w(TAG, "isSyncVerified failed", e)
            promise.resolve(false)
        }
    }

    /**
     * scrypt (RFC 7914) for the Google Drive backup key: the same derivation the JS layer does with
     * @noble/hashes, done natively because pure JS under Hermes takes tens of seconds. Inputs and
     * output are hex. The JS caller checks the result against an RFC 7914 test vector before it
     * uses this method for a backup. Parameter bounds are enforced in ProvianScrypt.
     */
    @ReactMethod
    fun scrypt(passwordHex: String, saltHex: String, n: Int, r: Int, p: Int, dkLen: Int, promise: Promise) {
        kdfExecutor.execute {
            var password: ByteArray? = null
            try {
                password = ProvianScrypt.fromHex(passwordHex)
                val key = ProvianScrypt.derive(password, ProvianScrypt.fromHex(saltHex), n, r, p, dkLen)
                val hex = ProvianScrypt.toHex(key)
                key.fill(0)
                promise.resolve(hex)
            } catch (e: Throwable) {
                // OutOfMemoryError included: the JS layer falls back to its own derivation.
                promise.reject("SCRYPT_ERROR", "scrypt failed: " + e.javaClass.simpleName)
            } finally {
                password?.fill(0)
            }
        }
    }

    /**
     * Allow JS to explicitly trigger the Google sign-in flow before
     * attempting recovery. Without this, a user installing on a fresh device
     * sees retrieve() return null and assumes there's no backup, when really
     * they just haven't authenticated.
     *
     * Resolves true when an account is now available (either was already
     * signed in, or completed the sign-in flow). Rejects on user cancellation
     * or activity unavailability so the JS layer can surface the error.
     */
    @ReactMethod
    fun signIn(promise: Promise) {
        if (driveAccount() != null) {
            promise.resolve(true)
            return
        }
        // requestSignIn must run on the main thread (it touches Activity).
        // ReactMethod calls land on the bridge thread, which is not main.
        val activity = reactApplicationContext.currentActivity
        if (activity == null) {
            promise.reject("NO_ACTIVITY", "Cannot show Google sign-in: no current activity")
            return
        }
        activity.runOnUiThread {
            requestSignIn(promise) { promise.resolve(true) }
        }
    }

    /**
     * Use another Google account, or grant the Drive app folder again: signs Provian out of the
     * current Google account (only Provian's sign-in; the account stays on the phone and other
     * devices keep their access), then opens Google's account chooser and consent screen. Resolves true once an account with the Drive
     * app folder is signed in; rejects on cancel, like signIn().
     */
    @ReactMethod
    fun chooseAccount(promise: Promise) {
        val activity = reactApplicationContext.currentActivity
        if (activity == null) {
            promise.reject("NO_ACTIVITY", "Cannot show Google sign-in: no current activity")
            return
        }
        activity.runOnUiThread {
            // Signed out, Google's sign-in shows the account chooser, and asks for the Drive folder
            // again when the chosen account has not granted it (or its grant was removed).
            GoogleSignIn.getClient(activity, signInOptions()).signOut().addOnCompleteListener {
                requestSignIn(promise) { promise.resolve(true) }
            }
        }
    }

    /** Sign Provian out of its Google account (the account itself stays on the phone). */
    @ReactMethod
    fun signOut(promise: Promise) {
        val client = GoogleSignIn.getClient(reactContext, signInOptions())
        client.signOut().addOnCompleteListener { task ->
            if (task.isSuccessful) promise.resolve(true)
            else promise.reject("SIGN_OUT_FAILED", "Google sign-out failed", task.exception)
        }
    }
}
