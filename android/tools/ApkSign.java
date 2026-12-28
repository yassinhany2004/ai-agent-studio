import com.android.apksig.ApkSigner;
import com.android.apksig.ApkVerifier;

import java.io.File;
import java.io.FileInputStream;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Build-time helper for AI Agent Studio's Android wrapper.
 *
 *   sign   <in.apk> <out.apk> <keystore.p12> <storepass> <alias> <signer-name>
 *   verify <apk> [--print-certs]
 *
 * Uses the official Android apksig library so v1 (JAR) and v2 signing schemes
 * are produced the same way apksigner does.
 */
public final class ApkSign {
    private ApkSign() {}

    public static void main(String[] args) throws Exception {
        if (args.length == 0) usage();
        String cmd = args[0];
        if ("sign".equals(cmd)) {
            if (args.length < 7) usage();
            sign(args[1], args[2], args[3], args[4], args[5], args[6]);
        } else if ("verify".equals(cmd)) {
            if (args.length < 2) usage();
            verify(args[1], args.length > 2 && "--print-certs".equals(args[2]));
        } else {
            usage();
        }
    }

    private static void usage() {
        System.err.println("usage: ApkSign sign <in.apk> <out.apk> <keystore.p12> <pass> <alias> <signer-name>");
        System.err.println("       ApkSign verify <apk> [--print-certs]");
        System.exit(2);
    }

    private static void sign(String inPath, String outPath, String ksPath, String password,
                             String alias, String signerName) throws Exception {
        KeyStore ks = KeyStore.getInstance("PKCS12");
        FileInputStream fis = new FileInputStream(ksPath);
        try {
            ks.load(fis, password.toCharArray());
        } finally {
            fis.close();
        }
        PrivateKey key = (PrivateKey) ks.getKey(alias, password.toCharArray());
        if (key == null) throw new IllegalArgumentException("key alias not found: " + alias);
        Certificate cert = ks.getCertificate(alias);
        if (!(cert instanceof X509Certificate)) throw new IllegalArgumentException("no X509 certificate for " + alias);
        List<X509Certificate> certs = new ArrayList<X509Certificate>();
        certs.add((X509Certificate) cert);

        ApkSigner.SignerConfig.Builder signerBuilder =
                new ApkSigner.SignerConfig.Builder(signerName, key, certs);
        ApkSigner.Builder builder = new ApkSigner.Builder(Collections.singletonList(signerBuilder.build()));
        builder.setInputApk(new File(inPath));
        builder.setOutputApk(new File(outPath));
        builder.setV1SigningEnabled(true);
        builder.setV2SigningEnabled(true);
        builder.setV3SigningEnabled(false);
        builder.setMinSdkVersion(24);
        ApkSigner signer = builder.build();
        signer.sign();
        System.out.println("signed " + outPath + " (v1 + v2)");
    }

    private static void verify(String apkPath, boolean printCerts) throws Exception {
        File apk = new File(apkPath);
        ApkVerifier.Result legacy = new ApkVerifier.Builder(apk)
                .setMinCheckedPlatformVersion(23).setMaxCheckedPlatformVersion(23)
                .build().verify();
        ApkVerifier.Result modern = new ApkVerifier.Builder(apk).build().verify();
        boolean v1 = legacy.isVerifiedUsingV1Scheme() && legacy.isVerified();
        boolean v2 = modern.isVerifiedUsingV2Scheme() && modern.isVerified();
        System.out.println("verified=" + (v1 && v2));
        System.out.println("v1=" + v1 + " v2=" + v2
                + " v3=" + modern.isVerifiedUsingV3Scheme());
        if (!legacy.getErrors().isEmpty()) {
            for (ApkVerifier.IssueWithParams issue : legacy.getErrors()) {
                System.out.println("v1 error: " + issue);
            }
        }
        if (!modern.getErrors().isEmpty()) {
            for (ApkVerifier.IssueWithParams issue : modern.getErrors()) {
                System.out.println("v2 error: " + issue);
            }
        }
        if (printCerts) {
            for (ApkVerifier.Result.V1SchemeSignerInfo s : legacy.getV1SchemeSigners()) {
                X509Certificate cert = s.getCertificate();
                System.out.println("v1 signer: " + s.getName() + " subject=" + cert.getSubjectX500Principal()
                        + " sha256=" + sha256Hex(cert.getEncoded()));
            }
            for (ApkVerifier.Result.V2SchemeSignerInfo s : modern.getV2SchemeSigners()) {
                X509Certificate cert = s.getCertificates().get(0);
                System.out.println("v2 signer: subject=" + cert.getSubjectX500Principal()
                        + " sha256=" + sha256Hex(cert.getEncoded()));
            }
        }
        if (!(v1 && v2)) System.exit(1);
    }

    private static String sha256Hex(byte[] data) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(data);
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) {
            sb.append(String.format("%02x", b & 0xff));
        }
        return sb.toString();
    }
}
