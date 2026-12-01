package com.provian.wallet;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.IntBuffer;
import java.security.GeneralSecurityException;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * scrypt (RFC 7914) for the Google Drive backup's key derivation.
 *
 * The JS layer derives the same key with @noble/hashes in the browser; on the phone that pure-JS
 * derivation takes tens of seconds under Hermes, so the Android app derives it here. The two must
 * agree bit for bit: a backup made on the phone restores in the web app and the other way round.
 * The JS caller checks this implementation against an RFC 7914 test vector before it trusts it.
 *
 * The large scratch array V (128 * r * N bytes: 64 MiB at N = 2^16, r = 8) lives in a direct
 * buffer, outside the Java heap's per-app limit, and is zeroed before it is released.
 *
 * Pure Java with no Android imports, so it compiles and runs on a desktop JVM for its own
 * known-answer check (ProvianScrypt.main).
 */
public final class ProvianScrypt {

    /** Parameter bounds the app will ever ask for; anything outside is refused. */
    public static final int MAX_LOG2_N = 20;
    public static final int MAX_R = 32;
    public static final int MAX_P = 16;
    public static final int MAX_DK_LEN = 64;

    private ProvianScrypt() {}

    public static byte[] derive(byte[] password, byte[] salt, int n, int r, int p, int dkLen)
            throws GeneralSecurityException {
        if (password == null || password.length == 0) throw new IllegalArgumentException("scrypt: empty password");
        if (salt == null) throw new IllegalArgumentException("scrypt: no salt");
        if (n < 2 || (n & (n - 1)) != 0 || n > (1 << MAX_LOG2_N)) throw new IllegalArgumentException("scrypt: N out of range");
        if (r < 1 || r > MAX_R) throw new IllegalArgumentException("scrypt: r out of range");
        if (p < 1 || p > MAX_P) throw new IllegalArgumentException("scrypt: p out of range");
        if (dkLen < 1 || dkLen > MAX_DK_LEN) throw new IllegalArgumentException("scrypt: dkLen out of range");

        final int blockInts = 32 * r; // 128 * r bytes
        byte[] b = pbkdf2Sha256Once(password, salt, p * 128 * r);
        int[] x = new int[blockInts];
        int[] y = new int[blockInts];
        int[] scratch = new int[16];
        ByteBuffer vBytes = ByteBuffer.allocateDirect(n * blockInts * 4).order(ByteOrder.nativeOrder());
        IntBuffer v = vBytes.asIntBuffer();
        try {
            for (int i = 0; i < p; i++) {
                int offset = i * 128 * r;
                for (int k = 0; k < blockInts; k++) x[k] = le32(b, offset + 4 * k);
                roMix(x, y, v, scratch, n, r);
                for (int k = 0; k < blockInts; k++) putLe32(b, offset + 4 * k, x[k]);
            }
            return pbkdf2Sha256Once(password, b, dkLen);
        } finally {
            for (int k = 0; k < v.capacity(); k++) v.put(k, 0);
            java.util.Arrays.fill(x, 0);
            java.util.Arrays.fill(y, 0);
            java.util.Arrays.fill(scratch, 0);
            java.util.Arrays.fill(b, (byte) 0);
        }
    }

    private static void roMix(int[] x, int[] y, IntBuffer v, int[] scratch, int n, int r) {
        final int blockInts = 32 * r;
        for (int i = 0; i < n; i++) {
            int base = i * blockInts;
            for (int k = 0; k < blockInts; k++) v.put(base + k, x[k]);
            blockMix(x, y, scratch, r);
        }
        for (int i = 0; i < n; i++) {
            int j = x[(2 * r - 1) * 16] & (n - 1);
            int base = j * blockInts;
            for (int k = 0; k < blockInts; k++) x[k] ^= v.get(base + k);
            blockMix(x, y, scratch, r);
        }
    }

    /** BlockMix_salsa20/8 in place on b (2r 64-byte blocks), using y as the output buffer. */
    private static void blockMix(int[] b, int[] y, int[] t, int r) {
        System.arraycopy(b, (2 * r - 1) * 16, t, 0, 16);
        for (int i = 0; i < 2 * r; i++) {
            for (int k = 0; k < 16; k++) t[k] ^= b[i * 16 + k];
            salsa20_8(t);
            // Even blocks go to the first half, odd blocks to the second.
            int dest = ((i & 1) == 0 ? (i / 2) : (r + i / 2)) * 16;
            System.arraycopy(t, 0, y, dest, 16);
        }
        System.arraycopy(y, 0, b, 0, 32 * r);
    }

    private static void salsa20_8(int[] b) {
        int x0 = b[0], x1 = b[1], x2 = b[2], x3 = b[3], x4 = b[4], x5 = b[5], x6 = b[6], x7 = b[7];
        int x8 = b[8], x9 = b[9], x10 = b[10], x11 = b[11], x12 = b[12], x13 = b[13], x14 = b[14], x15 = b[15];
        for (int i = 0; i < 8; i += 2) {
            x4 ^= Integer.rotateLeft(x0 + x12, 7);   x8 ^= Integer.rotateLeft(x4 + x0, 9);
            x12 ^= Integer.rotateLeft(x8 + x4, 13);  x0 ^= Integer.rotateLeft(x12 + x8, 18);
            x9 ^= Integer.rotateLeft(x5 + x1, 7);    x13 ^= Integer.rotateLeft(x9 + x5, 9);
            x1 ^= Integer.rotateLeft(x13 + x9, 13);  x5 ^= Integer.rotateLeft(x1 + x13, 18);
            x14 ^= Integer.rotateLeft(x10 + x6, 7);  x2 ^= Integer.rotateLeft(x14 + x10, 9);
            x6 ^= Integer.rotateLeft(x2 + x14, 13);  x10 ^= Integer.rotateLeft(x6 + x2, 18);
            x3 ^= Integer.rotateLeft(x15 + x11, 7);  x7 ^= Integer.rotateLeft(x3 + x15, 9);
            x11 ^= Integer.rotateLeft(x7 + x3, 13);  x15 ^= Integer.rotateLeft(x11 + x7, 18);
            x1 ^= Integer.rotateLeft(x0 + x3, 7);    x2 ^= Integer.rotateLeft(x1 + x0, 9);
            x3 ^= Integer.rotateLeft(x2 + x1, 13);   x0 ^= Integer.rotateLeft(x3 + x2, 18);
            x6 ^= Integer.rotateLeft(x5 + x4, 7);    x7 ^= Integer.rotateLeft(x6 + x5, 9);
            x4 ^= Integer.rotateLeft(x7 + x6, 13);   x5 ^= Integer.rotateLeft(x4 + x7, 18);
            x11 ^= Integer.rotateLeft(x10 + x9, 7);  x8 ^= Integer.rotateLeft(x11 + x10, 9);
            x9 ^= Integer.rotateLeft(x8 + x11, 13);  x10 ^= Integer.rotateLeft(x9 + x8, 18);
            x12 ^= Integer.rotateLeft(x15 + x14, 7); x13 ^= Integer.rotateLeft(x12 + x15, 9);
            x14 ^= Integer.rotateLeft(x13 + x12, 13); x15 ^= Integer.rotateLeft(x14 + x13, 18);
        }
        b[0] += x0; b[1] += x1; b[2] += x2; b[3] += x3; b[4] += x4; b[5] += x5; b[6] += x6; b[7] += x7;
        b[8] += x8; b[9] += x9; b[10] += x10; b[11] += x11; b[12] += x12; b[13] += x13; b[14] += x14; b[15] += x15;
    }

    /** PBKDF2-HMAC-SHA256 with one iteration (all scrypt needs), keyed by the raw password bytes. */
    private static byte[] pbkdf2Sha256Once(byte[] password, byte[] salt, int dkLen) throws GeneralSecurityException {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(password, "HmacSHA256"));
        byte[] out = new byte[dkLen];
        byte[] counter = new byte[4];
        int blocks = (dkLen + 31) / 32;
        for (int i = 1; i <= blocks; i++) {
            counter[0] = (byte) (i >>> 24);
            counter[1] = (byte) (i >>> 16);
            counter[2] = (byte) (i >>> 8);
            counter[3] = (byte) i;
            mac.update(salt);
            mac.update(counter);
            byte[] u = mac.doFinal();
            int pos = (i - 1) * 32;
            System.arraycopy(u, 0, out, pos, Math.min(32, dkLen - pos));
        }
        return out;
    }

    private static int le32(byte[] a, int i) {
        return (a[i] & 0xff) | ((a[i + 1] & 0xff) << 8) | ((a[i + 2] & 0xff) << 16) | ((a[i + 3] & 0xff) << 24);
    }

    private static void putLe32(byte[] a, int i, int v) {
        a[i] = (byte) v;
        a[i + 1] = (byte) (v >>> 8);
        a[i + 2] = (byte) (v >>> 16);
        a[i + 3] = (byte) (v >>> 24);
    }

    public static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) sb.append(String.format("%02x", value & 0xff));
        return sb.toString();
    }

    public static byte[] fromHex(String hex) {
        if (hex == null || (hex.length() & 1) != 0) throw new IllegalArgumentException("hex: odd length");
        byte[] out = new byte[hex.length() / 2];
        for (int i = 0; i < out.length; i++) {
            int hi = Character.digit(hex.charAt(2 * i), 16);
            int lo = Character.digit(hex.charAt(2 * i + 1), 16);
            if (hi < 0 || lo < 0) throw new IllegalArgumentException("hex: invalid digit");
            out[i] = (byte) ((hi << 4) | lo);
        }
        return out;
    }

    /** Desktop known-answer check: RFC 7914 section 12 vectors 2 and 3, then a timing of the backup parameters. */
    public static void main(String[] args) throws Exception {
        String v2 = toHex(derive("password".getBytes("UTF-8"), "NaCl".getBytes("UTF-8"), 1024, 8, 16, 64));
        String v2Expected = "fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b373162"
                + "2eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640";
        String v3 = toHex(derive("pleaseletmein".getBytes("UTF-8"), "SodiumChloride".getBytes("UTF-8"), 16384, 8, 1, 64));
        String v3Expected = "7023bdcb3afd7348461c06cd81fd38ebfda8fbba904f8e3ea9b543f6545da1f2"
                + "d5432955613f0fcf62d49705242a9af9e61e85dc0d651e40dfcf017b45575887";
        System.out.println("vector2 " + (v2.equals(v2Expected) ? "ok" : "MISMATCH " + v2));
        System.out.println("vector3 " + (v3.equals(v3Expected) ? "ok" : "MISMATCH " + v3));
        for (int run = 0; run < 3; run++) {
            long start = System.nanoTime();
            derive("correct horse battery".getBytes("UTF-8"), new byte[32], 1 << 16, 8, 1, 32);
            System.out.println("N=2^16 r=8 p=1: " + (System.nanoTime() - start) / 1_000_000 + " ms");
        }
        if (!v2.equals(v2Expected) || !v3.equals(v3Expected)) System.exit(1);
    }
}
