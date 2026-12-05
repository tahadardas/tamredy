#!/usr/bin/env python3
"""Focused, isolated release checks. Docker and the production host are never contacted."""
import hashlib
import importlib.util
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path


def import_script(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ROOT = Path(__file__).resolve().parent.parent
checks = import_script("release_checks", ROOT / "infra/docker/release/release-checks.py")
packaging = import_script("package_source", ROOT / "scripts/package-rc3-source.py")
acceptance = import_script("rc7_acceptance", ROOT / "scripts/record-rc7-acceptance.py")


class ReleaseChecks(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.flags = {name: "false" for name in (
            "LIVE_LOCATION_REDIS_ENABLED", "LOCATION_POSTGRES_FALLBACK_ENABLED", "SCHEDULED_VISITS_ENABLED",
            "OPEN_MARKETPLACE_ENABLED", "OPEN_DISPATCH_ENABLED", "GUARDIAN_NIGHT_POLICY_ENABLED",
            "GUARDIAN_ROUTING_ENABLED", "PUSH_ENABLED", "REALTIME_ENABLED", "VOICE_ENABLED")}
        self.flags["TAMREEDY_RELEASE"] = checks.RELEASE_VERSION
        self.flags["ACCOUNTING_CURRENCY_CODE"] = checks.OPERATIONAL_CURRENCY
        self.data = {"name": "tamreedy", "services": {
            "api": {"environment": dict(self.flags), "volumes": [{"source": "uploads", "target": "/data/uploads"}]},
            "worker": {"environment": dict(self.flags)},
        }, "volumes": {"uploads": {"name": "tamreedy_uploads"}}}

    def test_compose_refuses_flag_divergence_and_wrong_volume(self):
        checks.validate_compose(self.data, "tamreedy_uploads")
        with self.assertRaisesRegex(ValueError, "uploads volume"):
            checks.validate_compose(self.data, "wrong-volume")
        self.data["services"]["worker"]["environment"]["LIVE_LOCATION_REDIS_ENABLED"] = "true"
        with self.assertRaisesRegex(ValueError, "LIVE_LOCATION_REDIS_ENABLED"):
            checks.validate_compose(self.data, "tamreedy_uploads")

    def test_worker_credential_required_only_when_push_enabled(self):
        for service in ("api", "worker"):
            self.data["services"][service]["environment"]["PUSH_ENABLED"] = "true"
        with self.assertRaisesRegex(ValueError, "Worker credential file"):
            checks.validate_compose(self.data, "tamreedy_uploads")
        self.data["services"]["worker"]["environment"]["FCM_SERVICE_ACCOUNT_JSON"] = json.dumps(
            {"project_id": "synthetic", "client_email": "example.invalid", "private_key": "synthetic"})
        checks.validate_compose(self.data, "tamreedy_uploads")

    def test_archive_files_and_migration_manifest_must_match(self):
        release = self.root / "release"
        release.mkdir()
        migrations = release / "infra/db/migrations"
        migrations.mkdir(parents=True)
        transfer = self.root / "transfer"
        transfer.mkdir()
        source = "1" * 40
        files = {"release-source.json": json.dumps({"sourceCommit": source}).encode(),
                 "infra/db/migrations/080_schema.sql": b"SELECT 1;"}
        bundle = transfer / "tamreedy-server.tar.gz"
        with tarfile.open(bundle, "w:gz") as archive:
            for name, data in files.items():
                item = tarfile.TarInfo(name)
                item.size = len(data)
                archive.addfile(item, io.BytesIO(data))
                (release / name).write_bytes(data)
        bundle_hash = hashlib.sha256(bundle.read_bytes()).hexdigest()
        manifest = transfer / "RELEASE_MANIFEST.json"
        body = {"sourceCommit": source, "requiredMigrations": ["080_schema.sql"],
                "sourceBundle": [{"path": bundle.name, "sha256": bundle_hash}], "prebuiltImagesAvailable": False}
        manifest.write_text(json.dumps(body), encoding="utf-8")
        (transfer / "SHA256SUMS.txt").write_text(
            f"{bundle_hash}  {bundle.name}\n{hashlib.sha256(manifest.read_bytes()).hexdigest()}  {manifest.name}\n",
            encoding="utf-8")
        checks.verify_bundle(manifest, release, transfer)
        (migrations / "081_unapproved.sql").write_bytes(b"SELECT 1;")
        with self.assertRaisesRegex(ValueError, "outside its archive"):
            checks.verify_bundle(manifest, release, transfer)
        (migrations / "080_schema.sql").write_bytes(b"SELECT 2;")
        with self.assertRaisesRegex(ValueError, "Extracted release differs"):
            checks.verify_bundle(manifest, release, transfer)

    def test_archive_allowlist_excludes_sensitive_paths(self):
        from pathlib import PurePosixPath
        for name in ("infra/docker/.env", "apps/api/production.dump", "infra/docker/secrets/fcm.json",
                     "apps/api/firebase-service-account.json", "apps/api/node_modules/native.bin",
                     "apps/api/key.pem", "apps/api/id_ed25519"):
            self.assertFalse(packaging.allow_file(PurePosixPath(name)), name)
        self.assertTrue(packaging.allow_file(PurePosixPath("infra/docker/.env.prod.example")))

    def test_archive_includes_api_reference_cache_source_without_generated_cache(self):
        from pathlib import PurePosixPath
        self.assertTrue(packaging.allow_file(PurePosixPath("apps/api/src/cache/reference-cache.service.ts")))
        for name in ("apps/api/cache/result.bin", "apps/api/src/cache/.env",
                     "apps/api/src/cache/node_modules/dependency.js"):
            self.assertFalse(packaging.allow_file(PurePosixPath(name)), name)

    def test_rc7_certificate_rejects_stale_sha_and_skipped_or_absent_jobs(self):
        old = "1" * 40
        newer = "2" * 40
        accepted = {
            "sourceCommit": old, "releaseVersion": checks.RELEASE_VERSION, "targetBranch": checks.RELEASE_BRANCH,
            "softwareAcceptanceStatus": "SOFTWARE_ACCEPTANCE_PASS",
            "ci": {"testedSourceCommit": old, "workflow": "production-release-gate.yml", "runId": 1,
                   "runAttempt": 1, "jobs": dict.fromkeys(checks.MANDATORY_JOBS, "PASSED")},
            "performanceResults": {"sourceCommit": old, "status": "PASS"},
        }
        checks.verify_acceptance(accepted)
        with self.assertRaisesRegex(ValueError, "different source"):
            checks.verify_acceptance({**accepted, "sourceCommit": newer})
        for result in ("FAILED", "SKIPPED", "CANCELLED", "NOT_RUN"):
            with self.subTest(result=result), self.assertRaisesRegex(ValueError, "mandatory release job"):
                jobs = {**accepted["ci"]["jobs"], "security-regression": result}
                checks.verify_acceptance({**accepted, "ci": {**accepted["ci"], "jobs": jobs}})
        with self.assertRaisesRegex(ValueError, "performance evidence"):
            checks.verify_acceptance({**accepted, "performanceResults": {"sourceCommit": newer, "status": "PASS"}})

    def test_rc7_aggregation_demands_actual_job_artifacts(self):
        empty = self.root / "no-evidence"
        empty.mkdir()
        output = self.root / "output"
        jobs_claimed_success = {job: {"result": "success"} for job in acceptance.JOBS}
        self.assertFalse(acceptance.generate(empty, output, "1" * 40, jobs_claimed_success, 4, 1))
        manifest = json.loads((output / "RELEASE_MANIFEST.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["softwareAcceptanceStatus"], "SOFTWARE_ACCEPTANCE_BLOCKED")
        self.assertTrue(all(result == "NOT_RUN" for result in manifest["ci"]["jobs"].values()))

    def test_rc7_packaging_requires_all_release_migrations(self):
        stage = self.root / "snapshot"
        policy = stage / "packages/backend-policy/capabilities.mjs"
        policy.parent.mkdir(parents=True)
        policy.write_text("export const RELEASE_VERSION = '3.1.0-rc.7';\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "Required RC7 migrations"):
            packaging.release_identity(stage, {"108_support_complaints_workspace.sql"})
        self.assertEqual(packaging.release_identity(stage, packaging.RC7_MIGRATIONS), ("3.1.0-rc.7", "rc7"))

    def test_server_tar_declares_traversable_source_directories(self):
        stage = self.root / "source"
        name = "infra/db/migrations/080_schema.sql"
        sql = b"SELECT 1;"
        (stage / name).parent.mkdir(parents=True)
        (stage / name).write_bytes(sql)
        entry = tarfile.TarInfo(name)
        entry.size = len(sql)
        bundle, _ = packaging.archives(stage, {name: entry}, self.root)
        with tarfile.open(bundle) as archive:
            for path in ("infra", "infra/db", "infra/db/migrations"):
                directory = archive.getmember(path)
                self.assertTrue(directory.isdir())
                self.assertEqual(directory.mode, 0o755)


if __name__ == "__main__":
    unittest.main()
