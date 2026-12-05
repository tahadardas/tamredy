#!/usr/bin/env python3
"""Produce a candidate certificate outside the tested Git tree."""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

JOBS = {
    "backend": "backend-results.txt",
    "flutter": "flutter-results.txt",
    "docker-smoke": "docker-smoke.txt",
    "performance": "load-rc7.json",
    "release-package": "RELEASE_MANIFEST.json",
    "security-regression": "security-results.json",
}
STATUS = {"success": "PASSED", "failure": "FAILED", "cancelled": "CANCELLED", "skipped": "SKIPPED"}
VERSION = "3.1.0-rc.7"
BRANCH = "feature/tamreedy-rc7-final-software-acceptance"
BASE = "0bfcb31d448615cee6baad492084f56afd1c0f6f"
PROFILES = {
    "rc7": (VERSION, BRANCH, BASE),
    "rc9": ("3.1.0-rc.9", "feature/tamreedy-rc9-final-production",
            "3ff69e5ea436e97115b0568fcf9efee0bb879716"),
    "rc8": ("3.1.0-rc.8", "feature/tamreedy-rc8-engineering-acceptance",
            "cb5925c5c2f7fb19f0eb3388bdfe4f33b0078780"),
}


def json_read(path):
    if not path.is_file():
        return {}
    with path.open(encoding="utf-8-sig") as stream:
        return json.load(stream)


def checksum(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def generate(directory, output, tested_source, workflow_needs, run_id, run_attempt, profile="rc7"):
    version, branch, base = PROFILES[profile]
    jobs = {**JOBS, "performance": f"load-{profile}.json"}

    def matching(job, filename):
        location = directory / f"{profile}-{job}-{run_attempt}" if profile != "rc7" else directory
        return list(location.rglob(filename))

    if not re.fullmatch(r"[a-f0-9]{40}", tested_source):
        raise ValueError("Invalid source commit")
    matched = {}
    seen = {}
    for job, filename in jobs.items():
        matches = matching(job, filename)
        seen[job] = STATUS.get(workflow_needs.get(job, {}).get("result"), "NOT_RUN")
        if len(matches) != 1:
            if seen[job] == "PASSED":
                seen[job] = "NOT_RUN"
            continue
        matched[job] = matches[0]

    package = json_read(matched.get("release-package", Path("__missing__")))
    package_matches = (
        package.get("sourceCommit") == tested_source and package.get("releaseVersion") == version
        and package.get("targetBranch") == branch and package.get("auditedBaseCommit") == base
    )
    if not package_matches and seen["release-package"] == "PASSED":
        seen["release-package"] = "FAILED"
    for job in ("backend", "flutter", "docker-smoke"):
        if job in matched and not matched[job].read_text(encoding="utf-8-sig").startswith("Source " + tested_source + "\n"):
            seen[job] = "FAILED"

    perf = json_read(matched.get("performance", Path("__missing__")))
    socket_paths = matching("performance", "socket-load-500.json")
    socket = json_read(socket_paths[0]) if len(socket_paths) == 1 else {}
    if (perf.get("status") != "PASS" or perf.get("sourceCommit") != tested_source or
            socket.get("sourceCommit") != tested_source or socket.get("status") != "PASS" or
            socket.get("authenticatedPeak") != 500 or socket.get("crossAccountViolations") != 0):
        if seen["performance"] == "PASSED":
            seen["performance"] = "FAILED"

    security = json_read(matched.get("security-regression", Path("__missing__")))
    if security.get("sourceCommit") != tested_source or security.get("status") != "PASS":
        if seen["security-regression"] == "PASSED":
            seen["security-regression"] = "FAILED"

    artifacts = {}
    if package_matches:
        expected_bundles = {"tamreedy-server.tar.gz", "tamreedy-server.zip"}
        for item in package.get("sourceBundle", []):
            name = item.get("path")
            if name not in expected_bundles or name in artifacts:
                seen["release-package"] = "FAILED"
                continue
            path = matched["release-package"].parent / name
            if (not path.is_file() or path.is_symlink() or checksum(path) != item.get("sha256")
                    or path.stat().st_size != item.get("size")):
                seen["release-package"] = "FAILED"
            else:
                artifacts[name] = item["sha256"]
        if set(artifacts) != expected_bundles:
            seen["release-package"] = "FAILED"

    proof = {job: {"result": seen[job], "artifactFile": path.name, "sha256": checksum(path)}
             for job, path in matched.items()}
    for job in jobs:
        proof.setdefault(job, {"result": seen[job]})
    accepted = all(result == "PASSED" for result in seen.values())
    manifest = {
        **(package if package_matches else {}),
        "sourceCommit": tested_source, "auditedBaseCommit": base, "targetBranch": branch, "releaseVersion": version,
        "backendTestResults": proof["backend"],
        "flutterTestResults": proof["flutter"],
        "performanceResults": {
            "status": perf.get("status", "NOT_RUN"), "sourceCommit": perf.get("sourceCommit"),
            "metrics": perf.get("scenarios", []), "thresholdBreaches": perf.get("thresholdBreaches", []),
            "authenticatedSockets": socket.get("authenticatedPeak"),
        },
        "securityRegressionResults": {**proof["security-regression"], **security},
        "softwareAcceptanceStatus": "SOFTWARE_ACCEPTANCE_PASS" if accepted else "SOFTWARE_ACCEPTANCE_BLOCKED",
        "externalOperationalBlockers": [
            "Firebase delivery to real devices requires provider credentials and Android devices",
            "WebRTC audio/TURN requires real devices and a provider-backed connectivity check",
            "Deployment is a separate authorization and verification",
        ],
        "artifactSha256": artifacts,
        "ci": {"workflow": "production-release-gate.yml", "runId": run_id, "runAttempt": run_attempt,
               "testedSourceCommit": tested_source, "jobs": seen},
    }
    output.mkdir(parents=True, exist_ok=True)
    certificate = output / "RELEASE_MANIFEST.json"
    certificate.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n")
    sums = "".join(f"{digest}  {name}\n" for name, digest in sorted(artifacts.items()))
    sums += f"{checksum(certificate)}  RELEASE_MANIFEST.json\n"
    (output / "SHA256SUMS.txt").write_text(sums, encoding="utf-8", newline="\n")
    return accepted


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("source")
    parser.add_argument("needs", type=json.loads)
    parser.add_argument("run", type=int)
    parser.add_argument("attempt", type=int)
    parser.add_argument("--profile", choices=PROFILES, default="rc7")
    args = parser.parse_args()
    sys.exit(0 if generate(args.evidence, args.destination, args.source, args.needs,
                           args.run, args.attempt, args.profile) else 1)
