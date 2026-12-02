import crypto from 'node:crypto';

const CERT_B64 =
  'MIICZjCCAgygAwIBAgIDAasDMAoGCCqGSM49BAMCMDwxCzAJBgNVBAYTAlVTMRUw' +
  'EwYDVQQKDAxFeGFtcGxlLCBPcmcxFjAUBgNVBAMMDSouZXhhbXBsZS5jb20wHhcN' +
  'MjUwMTAyMDMwNDA1WhcNMzUxMjE1MTQxNTE2WjA8MQswCQYDVQQGEwJVUzEVMBMG' +
  'A1UECgwMRXhhbXBsZSwgT3JnMRYwFAYDVQQDDA0qLmV4YW1wbGUuY29tMFkwEwYH' +
  'KoZIzj0CAQYIKoZIzj0DAQcDQgAEtA4gr6ua09jocDDcLL36VGBiz2O+mC6fSD1y' +
  '1XJJ1iXgTtFUc/zE+9Jk5BIXU2WzYfwX1ywr/R9YbSvz4cNRmaOB/DCB+TAPBgNV' +
  'HRMBAf8EBTADAQH/MGYGA1UdEQRfMF2CDSouZXhhbXBsZS5jb22CC2V4YW1wbGUu' +
  'Y29tgQ9vcHNAZXhhbXBsZS5jb22HBH8AAAGHEAAAAAAAAAAAAAAAAAAAAAGGFmh0' +
  'dHBzOi8vZXhhbXBsZS5jb20vaWQwHQYDVR0lBBYwFAYIKwYBBQUHAwEGCCsGAQUF' +
  'BwMCMF8GCCsGAQUFBwEBBFMwUTAjBggrBgEFBQcwAYYXaHR0cDovL29jc3AuZXhh' +
  'bXBsZS5jb20wKgYIKwYBBQUHMAKGHmh0dHA6Ly9jYS5leGFtcGxlLmNvbS9jZXJ0' +
  'LmNydDAKBggqhkjOPQQDAgNIADBFAiAyUQjDI0p91RRsW12jeihjf+2Af9NRqUdp' +
  'e/odbmqyZAIhANeWvsiYq2SaQmQ7SAjRFc4ZsF7IvzJ/bo9ZOIodHFKJ';

const PRIV_B64 =
  'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgHzgInxTg44hy6vLS' +
  'yVeRr+qJkv9KCFcAZjhbkUCZpHOhRANCAAS0DiCvq5rT2OhwMNwsvfpUYGLPY76Y' +
  'Lp9IPXLVcknWJeBO0VRz/MT70mTkEhdTZbNh/BfXLCv9H1htK/Phw1GZ';

const OTHER_PUB_B64 =
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEk8IHwCreI3rBG9hGrov6CeFlQOnc' +
  'tBm1xZM3PV46HM89RyiGgdK6OHC7UF1/57nshIllPpJJ8ug/f6psSndmrA==';

const certDer = Buffer.from(CERT_B64, 'base64');
const cert = new crypto.X509Certificate(certDer);
const certFromPem = new crypto.X509Certificate(cert.toString());
const privKey = crypto.createPrivateKey({
  key: Buffer.from(PRIV_B64, 'base64'),
  format: 'der',
  type: 'pkcs8',
});
const otherPub = crypto.createPublicKey({
  key: Buffer.from(OTHER_PUB_B64, 'base64'),
  format: 'der',
  type: 'spki',
});

console.log(
  JSON.stringify({
    subject: cert.subject,
    issuer: cert.issuer,
    subjectAltName: cert.subjectAltName,
    infoAccess: cert.infoAccess,
    validFrom: cert.validFrom,
    validTo: cert.validTo,
    validFromIso: cert.validFromDate.toISOString(),
    validToIso: cert.validToDate.toISOString(),
    serialNumber: cert.serialNumber,
    fingerprint: cert.fingerprint,
    fingerprint256: cert.fingerprint256,
    fingerprint512: cert.fingerprint512,
    ca: cert.ca,
    keyUsage: cert.keyUsage,
    issuerCertificate: cert.issuerCertificate ?? null,
    pubKeyType: cert.publicKey.asymmetricKeyType,
    pubKeyCurve: cert.publicKey.asymmetricKeyDetails?.namedCurve,
    rawMatches: cert.raw.equals(certDer),
    pemRoundtrip: certFromPem.fingerprint256 === cert.fingerprint256,
    toJsonMatchesToString: cert.toJSON() === cert.toString(),
    checkHostWildcard: cert.checkHost('api.example.com') ?? null,
    checkHostNoWildcard: cert.checkHost('api.example.com', { wildcards: false }) ?? null,
    checkHostApex: cert.checkHost('example.com') ?? null,
    checkHostMiss: cert.checkHost('other.org') ?? null,
    checkEmailHit: cert.checkEmail('ops@example.com') ?? null,
    checkEmailMiss: cert.checkEmail('nope@example.com') ?? null,
    checkIp4: cert.checkIP('127.0.0.1') ?? null,
    checkIp6: cert.checkIP('::1') ?? null,
    checkIpMiss: cert.checkIP('10.0.0.1') ?? null,
    checkIssuedSelf: cert.checkIssued(cert),
    checkPrivateKeyMatch: cert.checkPrivateKey(privKey),
    verifySelf: cert.verify(cert.publicKey),
    verifyOther: cert.verify(otherPub),
  }),
);
