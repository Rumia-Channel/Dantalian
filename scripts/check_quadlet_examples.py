#!/usr/bin/env python3
"""Static validation for the generic Dantalian Quadlet examples.

This does not require Podman or systemd. It verifies the repository contract:
- old deploy/quadlet path is gone; generic samples live under deploy/examples/quadlet
- no fixed CPU/memory or tmpfs sample settings remain
- disk-backed /work volume + ephemeral health file are wired correctly
- environment and Podman-secret responsibilities are separated by container role
- image directories are owned by the non-root uid/gid 10001 without chmod 777
"""

from __future__ import annotations

import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SAMPLE_DIR = ROOT / "deploy" / "examples" / "quadlet"
OLD_DIR = ROOT / "deploy" / "quadlet"

REQUIRED_FILES = [
    "dantalian.container",
    "dantalian-audio-processor.container",
    "dantalian.network",
    "dantalian-data.volume",
    "dantalian-cache.volume",
    "dantalian-audio-tmp.volume",
    "dantalian.env.example",
    "audio-processor.env.example",
    "README.md",
]

SERVER_SECRETS = {
    "dantalian-api-token",
    "dantalian-processor-token",
    "dantalian-wasabi-access-key-id",
    "dantalian-wasabi-secret-access-key",
}
PROCESSOR_SECRETS = {
    "dantalian-processor-token",
    "dantalian-processor-wasabi-access-key-id",
    "dantalian-processor-wasabi-secret-access-key",
}

failures: list[str] = []


def check(condition: bool, message: str) -> None:
    if not condition:
        failures.append(message)


def parse_unit(path: pathlib.Path) -> dict[str, list[tuple[str, str]]]:
    sections: dict[str, list[tuple[str, str]]] = {}
    current = ""
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith(("#", ";")):
            continue
        if line.startswith("[") and line.endswith("]"):
            current = line[1:-1]
            sections.setdefault(current, [])
            continue
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        sections.setdefault(current, []).append((key.strip(), value.strip()))
    return sections


def values(sections, section: str, key: str) -> list[str]:
    return [value for k, value in sections.get(section, []) if k == key]


def value(sections, section: str, key: str, default: str = "") -> str:
    found = values(sections, section, key)
    return found[-1] if found else default


def parse_env(path: pathlib.Path) -> dict[str, str]:
    env: dict[str, str] = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        env[key.strip()] = val.strip()
    return env


def check_secrets(sections, expected: set[str], label: str) -> None:
    declared: set[str] = set()
    for secret in values(sections, "Container", "Secret"):
        parts = [part.strip() for part in secret.split(",")]
        name = parts[0]
        opts = dict(part.split("=", 1) for part in parts[1:] if "=" in part)
        declared.add(name)
        check(name in expected, f"{label}: unexpected Secret {name}")
        check(opts.get("type") == "mount", f"{label}: Secret {name} must be type=mount")
        check(opts.get("target") == name, f"{label}: Secret {name} must target {name} (under /run/secrets)")
        check(opts.get("uid") == "10001", f"{label}: Secret {name} must be owned by uid 10001")
        check(opts.get("gid") == "10001", f"{label}: Secret {name} must be group gid 10001")
        check(opts.get("mode") in ("0400", "400"), f"{label}: Secret {name} must be mode 0400")
    check(declared == expected, f"{label}: declared secrets {sorted(declared)} != expected {sorted(expected)}")


def check_no_fixed_resources(sections, label: str) -> None:
    container = sections.get("Container", [])
    for key, _ in container:
        check(key != "PodmanArgs", f"{label}: fixed/extra PodmanArgs must not be active")
        check(key != "Tmpfs", f"{label}: tmpfs must not be configured for the workspace")
        check(key != "PublishPort" or label == "dantalian.container", f"{label}: unexpected PublishPort")
    service = sections.get("Service", [])
    for key, _ in service:
        check(
            key not in {"MemoryHigh", "MemoryMax", "MemoryMin", "MemoryLow", "CPUQuota", "CPUWeight"},
            f"{label}: resource limit {key} must remain an optional commented example",
        )
    text = "\n".join(f"{k}={v}" for s in sections.values() for k, v in s)
    for banned in ("--memory", "--cpus", "size=1g", "Tmpfs="):
        check(banned not in text, f"{label}: banned fixed setting {banned!r} is active")
    check(value(sections, "Container", "AutoUpdate") == "", f"{label}: AutoUpdate must be disabled by default")


def check_service(sections, label: str) -> None:
    check(value(sections, "Service", "Restart") == "on-failure", f"{label}: Restart=on-failure required")
    check(value(sections, "Service", "RestartSec") == "5", f"{label}: RestartSec=5 required")
    check(value(sections, "Service", "TimeoutStopSec") == "60", f"{label}: TimeoutStopSec=60 required")
    check(value(sections, "Install", "WantedBy") == "default.target", f"{label}: WantedBy=default.target required")


def main() -> int:
    check(not OLD_DIR.exists(), "old deploy/quadlet directory must be removed (no dual maintenance)")
    for name in REQUIRED_FILES:
        check((SAMPLE_DIR / name).is_file(), f"missing sample file: deploy/examples/quadlet/{name}")

    server_path = SAMPLE_DIR / "dantalian.container"
    processor_path = SAMPLE_DIR / "dantalian-audio-processor.container"
    if server_path.is_file() and processor_path.is_file():
        server = parse_unit(server_path)
        processor = parse_unit(processor_path)
        server_env = " ".join(values(server, "Container", "Environment"))
        proc_env = " ".join(values(processor, "Container", "Environment"))

        # --- server container ---
        check(value(server, "Container", "PublishPort") == "127.0.0.1:3000:3000", "server: loopback PublishPort 127.0.0.1:3000:3000 required")
        check(len(values(server, "Container", "PublishPort")) == 1, "server: exactly one PublishPort expected")
        for expected in ("DANTALIAN_PROFILE=server", "DANTALIAN_STORAGE_BACKEND=s3", "BIND_ADDR=0.0.0.0", "PORT=3000", "DATA_DIR=/data", "DANTALIAN_CACHE_DIR=/cache"):
            check(expected in server_env, f"server: Environment missing {expected}")
        check(value(server, "Unit", "Wants").find("network-online.target") >= 0, "server: Wants network-online.target required")
        check(value(server, "Unit", "Requires") == "", "server: must not have Requires=")
        check(value(server, "Container", "EnvironmentFile") == "%h/.config/dantalian/dantalian.env", "server: wrong EnvironmentFile")
        check(value(server, "Container", "Network") == "dantalian.network", "server: Network=dantalian.network required")
        check(value(server, "Container", "ContainerName") == "dantalian", "server: ContainerName=dantalian required for DNS")
        check(value(server, "Container", "Image") == "ghcr.io/rumia-channel/dantalian:stable", "server: image tag mismatch")
        server_volumes = set(values(server, "Container", "Volume"))
        check("dantalian-data.volume:/data:Z" in server_volumes, "server: data volume mount missing")
        check("dantalian-cache.volume:/cache:Z" in server_volumes, "server: cache volume mount missing")
        check(all("/config" not in v for v in server_volumes), "server: must not bind-mount /config over image-owned config in the sample")
        check_secrets(server, SERVER_SECRETS, "server")
        check_no_fixed_resources(server, "dantalian.container")
        check_service(server, "server")

        # --- processor container ---
        check(values(processor, "Container", "PublishPort") == [], "processor: must publish no ports")
        for expected in (
            "DANTALIAN_PROCESSOR_CONCURRENCY=1",
            "DANTALIAN_PROCESSOR_TMP_DIR=/work",
            "DANTALIAN_PROCESSOR_HEALTH_FILE=/tmp/dantalian-audio-processor.health",
        ):
            check(expected in proc_env, f"processor: Environment missing {expected}")
        for forbidden in ("DANTALIAN_API_TOKEN", "DANTALIAN_API_TOKEN_FILE"):
            check(forbidden not in proc_env, f"processor: {forbidden} must not be passed")
        check(value(processor, "Container", "EnvironmentFile") == "%h/.config/dantalian/audio-processor.env", "processor: must use separate audio-processor.env")
        check(value(processor, "Container", "Network") == "dantalian.network", "processor: Network=dantalian.network required")
        check(value(processor, "Container", "ContainerName") == "dantalian-audio-processor", "processor: ContainerName mismatch")
        check(value(processor, "Container", "Image") == "ghcr.io/rumia-channel/dantalian-audio-processor:stable", "processor: image tag mismatch")
        processor_volumes = values(processor, "Container", "Volume")
        check(processor_volumes == ["dantalian-audio-tmp.volume:/work:Z"], f"processor: expected only /work disk volume, got {processor_volumes}")
        after = value(processor, "Unit", "After").split()
        wants = value(processor, "Unit", "Wants").split()
        check("dantalian.service" in after and "network-online.target" in after, "processor: After must include dantalian.service and network-online.target")
        check("dantalian.service" in wants and "network-online.target" in wants, "processor: Wants must include dantalian.service and network-online.target (restart-safe)")
        check(value(processor, "Unit", "Requires") == "", "processor: must not use Requires=dantalian.service (would stop on server restart)")
        check_secrets(processor, PROCESSOR_SECRETS, "processor")
        check_no_fixed_resources(processor, "dantalian-audio-processor.container")
        check_service(processor, "processor")

        # --- env examples ---
        server_env_path = SAMPLE_DIR / "dantalian.env.example"
        proc_env_path = SAMPLE_DIR / "audio-processor.env.example"
        if server_env_path.is_file():
            env = parse_env(server_env_path)
            check(env.get("DANTALIAN_PROFILE") == "server", "dantalian.env.example: profile must be server")
            check(env.get("DANTALIAN_STORAGE_BACKEND") == "s3", "dantalian.env.example: backend must be s3")
            check(env.get("DATA_DIR") == "/data", "dantalian.env.example: DATA_DIR=/data required")
            check(env.get("DANTALIAN_CACHE_DIR") == "/cache", "dantalian.env.example: cache dir must be /cache")
            allowed_server_keys = {"DANTALIAN_PROCESSOR_TOKEN_FILE", "DANTALIAN_PROCESSOR_TOKEN"}
            check(not any((k.startswith(("DANTALIAN_PROCESSOR_", "DANTALIAN_INTERNAL_API_URL", "DANTALIAN_PROCESSOR_CONCURRENCY")) and k not in allowed_server_keys) for k in env), "dantalian.env.example: processor runtime keys must not be in server env")
            for key in ("DANTALIAN_API_TOKEN_FILE", "DANTALIAN_PROCESSOR_TOKEN_FILE", "WASABI_ACCESS_KEY_ID_FILE", "WASABI_SECRET_ACCESS_KEY_FILE"):
                val = env.get(key, "")
                check(val.startswith("/run/secrets/") and val.split("/")[-1] in SERVER_SECRETS, f"dantalian.env.example: {key} must reference a server Podman secret under /run/secrets")
            for key in ("WASABI_ENDPOINT", "WASABI_REGION", "WASABI_BUCKET"):
                check(bool(env.get(key)), f"dantalian.env.example: missing {key}")

        if proc_env_path.is_file():
            env = parse_env(proc_env_path)
            check(env.get("DANTALIAN_INTERNAL_API_URL") == "http://dantalian:3000", "audio-processor.env.example: internal API URL must use container DNS name")
            check(env.get("DANTALIAN_PROCESSOR_CONCURRENCY") == "1", "audio-processor.env.example: concurrency default must remain 1")
            check(env.get("DANTALIAN_PROCESSOR_TMP_DIR") == "/work", "audio-processor.env.example: TMP dir must be /work")
            check(env.get("DANTALIAN_PROCESSOR_HEALTH_FILE") == "/tmp/dantalian-audio-processor.health", "audio-processor.env.example: health file must be on ephemeral /tmp")
            check(env.get("DANTALIAN_PROCESSOR_MAX_INPUT_BYTES") == str(3 * 1024 ** 3), "audio-processor.env.example: max input default changed")
            check(env.get("DANTALIAN_PROCESSOR_MAX_TEMP_BYTES") == str(4 * 1024 ** 3), "audio-processor.env.example: max temp default changed")
            check(env.get("DANTALIAN_PROCESSOR_MIN_FREE_BYTES") == str(512 * 1024 ** 2), "audio-processor.env.example: min free default changed")
            check("DANTALIAN_API_TOKEN" not in env and "DANTALIAN_API_TOKEN_FILE" not in env, "audio-processor.env.example: server admin token must not be present")
            check("DANTALIAN_PROCESSOR_TOKEN" not in env, "audio-processor.env.example: use the secret file variable, not a direct secret placeholder")
            for key in ("DANTALIAN_PROCESSOR_TOKEN_FILE", "WASABI_ACCESS_KEY_ID_FILE", "WASABI_SECRET_ACCESS_KEY_FILE"):
                val = env.get(key, "")
                check(val.startswith("/run/secrets/") and val.split("/")[-1] in PROCESSOR_SECRETS, f"audio-processor.env.example: {key} must reference a processor Podman secret under /run/secrets")
            check(bool(env.get("WASABI_ENDPOINT")) and bool(env.get("WASABI_REGION")) and bool(env.get("WASABI_BUCKET")), "audio-processor.env.example: missing Wasabi connection settings")

    # --- network / volumes / images ---
    network = parse_unit(SAMPLE_DIR / "dantalian.network")
    check(value(network, "Network", "NetworkName") == "dantalian", "network: NetworkName=dantalian required")
    check(value(network, "Network", "Driver") == "bridge", "network: bridge driver required")
    check(value(network, "Network", "Internal").lower() not in ("true", "yes", "1"), "network: must allow S3 egress (not internal)")
    for volume_file, expected in (
        ("dantalian-data.volume", "dantalian-data"),
        ("dantalian-cache.volume", "dantalian-cache"),
        ("dantalian-audio-tmp.volume", "dantalian-audio-tmp"),
    ):
        if (SAMPLE_DIR / volume_file).is_file():
            unit = parse_unit(SAMPLE_DIR / volume_file)
            check(value(unit, "Volume", "VolumeName") == expected, f"{volume_file}: VolumeName mismatch")

    root_dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    proc_dockerfile = (ROOT / "container" / "Dockerfile").read_text(encoding="utf-8")
    for label, dockerfile in (("Dockerfile", root_dockerfile), ("container/Dockerfile", proc_dockerfile)):
        check("USER dantalian" in dockerfile, f"{label}: must run as non-root image user")
        check("chmod 777" not in dockerfile and "chmod -R 777" not in dockerfile, f"{label}: must not rely on chmod 777")
        check("groupadd --gid 10001 dantalian" in dockerfile and "useradd --uid 10001" in dockerfile, f"{label}: uid/gid 10001 user required")
    check(all(p in root_dockerfile for p in ("/data", "/cache", "/config")), "Dockerfile: server dirs /data /cache /config must be created/owned")
    check("chown dantalian:dantalian /data /cache /config" in root_dockerfile, "Dockerfile: /data /cache /config must be owned by dantalian")
    check("install -d -m 0750 -o dantalian -g dantalian /work" in proc_dockerfile, "container/Dockerfile: /work must be created owned by dantalian (uid/gid 10001)")
    check("DANTALIAN_PROCESSOR_TMP_DIR=/work" in proc_dockerfile or "DANTALIAN_PROCESSOR_TMP_DIR=/tmp" in proc_dockerfile, "container/Dockerfile: processor tmp default must be documented")
    check("dependency-cache layer" in root_dockerfile.lower() and "dependency-cache layer" in proc_dockerfile.lower(), "Dockerfiles: dependency cache layer comment missing")

    # --- docs should not point at the removed path ---
    for path in list((ROOT / "docs").glob("*.md")) + [ROOT / "README.md", ROOT / "Dockerfile", ROOT / "container" / "Dockerfile"]:
        if path.is_file():
            text = path.read_text(encoding="utf-8")
            check("deploy/quadlet" not in text, f"{path.relative_to(ROOT)}: stale deploy/quadlet reference")
            check("deploy\\quadlet" not in text, f"{path.relative_to(ROOT)}: stale deploy\\quadlet reference")
    for path in SAMPLE_DIR.glob("*"):
        if path.is_file():
            text = path.read_text(encoding="utf-8")
            check("deploy/quadlet" not in text, f"{path.relative_to(ROOT)}: stale deploy/quadlet reference")

    if failures:
        print(f"Quadlet example validation FAILED ({len(failures)} issue(s)):")
        for failure in failures:
            print(f"  - {failure}")
        return 1
    print("Quadlet example validation passed:")
    print("  - generic samples under deploy/examples/quadlet/ (old deploy/quadlet absent)")
    print("  - no fixed CPU/memory limits or tmpfs; disk-backed /work + separate /tmp health file")
    print("  - server/processor env and Podman secrets separated by role (uid/gid 10001, mode 0400)")
    print("  - restart-safe processor dependency (Wants/After), TimeoutStopSec=60")
    print("  - image dir ownership (/data,/cache,/config,/work) without chmod 777")
    print("  - docs contain no stale deploy/quadlet references")
    return 0


if __name__ == "__main__":
    sys.exit(main())
