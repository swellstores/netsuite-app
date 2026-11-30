import { createKeyAndCertificate } from "./lib/crypto";
import { connectionFrom, dropToken } from "./lib/netsuite";
import { readSettings } from "./lib/start";

export const config: SwellConfig = {
  description: "Make a key pair for the NetSuite connection and show the certificate to upload in NetSuite",
  action: true,
};

export default async function (req: SwellRequest) {
  const settings = await readSettings(req.swell);
  const replacing = Boolean((settings.connection?.private_key || "").trim());
  const made = await createKeyAndCertificate(`Swell ${req.store?.id || ""} NetSuite app`.replace(/\s+/g, " ").trim());
  dropToken(connectionFrom(settings));
  await req.swell.put(`/settings/${req.appId}`, {
    connection: { private_key: made.privateKeyPem, certificate: made.certificatePem, certificate_id: null },
  });
  return {
    message: [
      `Certificate created, valid until ${made.validUntil.slice(0, 10)}.`,
      "Copy it from Certificate to upload in NetSuite into a file named swell.pem.",
      "In NetSuite, open Setup > Integration > Manage Authentication > OAuth 2.0 Client Credentials (M2M) Setup, choose Create New, pick the integration user, its role and the integration record, and upload the file.",
      "Then paste the certificate ID NetSuite shows into Certificate ID, save, and choose Test connection.",
      replacing ? "The previous certificate no longer works with this app: remove it in NetSuite." : "",
    ]
      .filter(Boolean)
      .join(" "),
  };
}
