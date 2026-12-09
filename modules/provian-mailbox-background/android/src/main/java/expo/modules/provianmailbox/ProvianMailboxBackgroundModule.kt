package expo.modules.provianmailbox

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.Executors
import java.util.concurrent.Future

private object MailboxProcessing {
  const val JOB_ID = 0x50456d
  val main = Handler(Looper.getMainLooper())
  val worker = Executors.newSingleThreadExecutor()

  fun schedule(context: Context, retry: Boolean) {
    val scheduler = context.getSystemService(JobScheduler::class.java)
    if (scheduler.getPendingJob(JOB_ID) != null) return
    val delayMs = if (retry) 15L * 60_000 else 24L * 60 * 60_000
    val job = JobInfo.Builder(JOB_ID, ComponentName(context, MailboxProcessingService::class.java))
      .setMinimumLatency(delayMs)
      .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
      .setRequiresCharging(true)
      .setPersisted(true)
      .setBackoffCriteria(15L * 60_000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
      .build()
    scheduler.schedule(job)
  }
}

class MailboxProcessingService : JobService() {
  private var running: JobParameters? = null
  private var work: Future<*>? = null

  override fun onStartJob(params: JobParameters): Boolean {
    running = params
    work = MailboxProcessing.worker.submit {
      val result = MailboxReceiver(applicationContext).receive()
      MailboxProcessing.main.post {
        if (running !== params) return@post
        running = null
        jobFinished(params, !result.complete)
        if (result.complete) MailboxProcessing.main.post { MailboxProcessing.schedule(applicationContext, false) }
      }
    }
    return true
  }

  override fun onStopJob(params: JobParameters): Boolean {
    if (running === params) {
      running = null
      work?.cancel(true)
    }
    return true
  }
}

class ProvianMailboxBackgroundModule : Module() {
  private val context: Context
    get() = requireNotNull(appContext.reactContext).applicationContext

  override fun definition() = ModuleDefinition {
    Name("ProvianMailboxBackground")
    AsyncFunction("needsCredential") { MailboxReceiver(context).needsCredential() }
    AsyncFunction("install") { credential: String, scope: String, relay: String, renewAt: Double ->
      val app = context
      MailboxReceiver(app).install(credential, scope, relay, renewAt.toLong())
      MailboxProcessing.schedule(app, true)
    }
    AsyncFunction("receive") { promise: Promise ->
      val app = context
      MailboxProcessing.worker.execute { promise.resolve(MailboxReceiver(app).receive().downloaded) }
    }
    AsyncFunction("staged") { after: String -> MailboxReceiver(context).staged(after) }
    AsyncFunction("remove") { name: String -> MailboxReceiver(context).remove(name) }
    AsyncFunction("writeMeterFile") { path: String, text: String -> MailboxReceiver(context).writeMeterFile(path, text) }
    AsyncFunction("cancel") {
      val app = context
      app.getSystemService(JobScheduler::class.java).cancel(MailboxProcessing.JOB_ID)
      MailboxReceiver(app).clearCredential()
    }
  }
}
