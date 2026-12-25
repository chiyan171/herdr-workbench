// A certificate for https servers on this computer, made for the test.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function certificate(dir) {
  const [key, cert] = ["key.pem", "cert.pem"].map((f) => path.join(dir, f));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost"], { stdio: "ignore" });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}
