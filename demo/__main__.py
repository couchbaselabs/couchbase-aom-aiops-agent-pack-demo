"""`python -m demo <role>`: one image, four processes."""
import os
import sys

import uvicorn

ROLES = {
    "console": ("demo.app:create_app", 8443),
    "mcp-servers": ("aiops_pack.mcp_servers.app:create_app", 8200),
    "simulator": ("aiops_pack.simulator.app:create_app", 8300),
    "local-aom": ("demo.local_aom:create_app", 8090),
}


def self_signed(directory: str) -> tuple[str, str]:
    """HTTPS out of the box, like the AOM dashboard: a throwaway certificate
    made at start. Mount your own and set DEMO_TLS_CERT / DEMO_TLS_KEY."""
    import datetime
    import ipaddress

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    cert_path, key_path = os.path.join(directory, "tls.crt"), os.path.join(directory, "tls.key")
    if os.path.exists(cert_path) and os.path.exists(key_path):
        return cert_path, key_path
    os.makedirs(directory, exist_ok=True)
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "aiops-demo-console")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(minutes=5)).not_valid_after(now + datetime.timedelta(days=365))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost"), x509.DNSName("aiops-demo-console"),
                                                        x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
            .sign(key, hashes.SHA256()))
    fd = os.open(key_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as fh:
        fh.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,
                                   serialization.NoEncryption()))
    with open(cert_path, "wb") as fh:
        fh.write(cert.public_bytes(serialization.Encoding.PEM))
    return cert_path, key_path


def main() -> int:
    role = sys.argv[1] if len(sys.argv) > 1 else "console"
    if role not in ROLES:
        print(f"usage: python -m demo [{' | '.join(ROLES)}]", file=sys.stderr)
        return 2
    target, port = ROLES[role]
    kwargs = {"factory": True, "host": "0.0.0.0", "port": int(os.getenv("PORT", port)),
              "log_level": os.getenv("LOG_LEVEL", "info").lower()}
    if role == "console" and os.getenv("DEMO_TLS", "self-signed").lower() != "off":
        cert, key = os.getenv("DEMO_TLS_CERT"), os.getenv("DEMO_TLS_KEY")
        if not (cert and key):
            cert, key = self_signed(os.getenv("DEMO_TLS_DIR", "/data/tls"))
        kwargs.update(ssl_certfile=cert, ssl_keyfile=key)
    uvicorn.run(target, **kwargs)
    return 0


if __name__ == "__main__":
    sys.exit(main())
