#!/usr/bin/env python3
import argparse
import datetime
import hashlib
import json
import os
import pathlib
import shutil
import sqlite3
import tarfile
import tempfile


ROOT = pathlib.Path(__file__).resolve().parent


def data_root(value=None):
    return pathlib.Path(value or os.environ.get("OCS_DATA_DIR", ROOT / "data")).resolve()


def file_digest(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def backup_database(source, target):
    if not source.is_file():
        return
    with sqlite3.connect(source) as input_db, sqlite3.connect(target) as output_db:
        input_db.backup(output_db)


def create_backup(args):
    source = data_root(args.data_dir)
    output_dir = pathlib.Path(args.output).expanduser().resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    archive = output_dir / f"open-canvas-studio-{timestamp}.tar.gz"
    with tempfile.TemporaryDirectory() as temporary:
        staging = pathlib.Path(temporary) / "open-canvas-studio-data"
        staging.mkdir()
        backup_database(source / "open-canvas-studio.sqlite3", staging / "open-canvas-studio.sqlite3")
        for name in ("assets", "projects", "versions"):
            if (source / name).is_dir():
                shutil.copytree(source / name, staging / name)
        for name in (".secret", "providers.enc"):
            if (source / name).is_file():
                shutil.copy2(source / name, staging / name)
        files = sorted(path for path in staging.rglob("*") if path.is_file())
        manifest = {
            "createdAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "files": {str(path.relative_to(staging)): {"size": path.stat().st_size, "sha256": file_digest(path)} for path in files},
        }
        (staging / "backup-manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), "utf-8")
        with tarfile.open(archive, "w:gz") as bundle:
            bundle.add(staging, arcname=staging.name)
    os.chmod(archive, 0o600)
    print(archive)


def verify_data(args):
    source = data_root(args.data_dir)
    errors = []
    database = source / "open-canvas-studio.sqlite3"
    if database.is_file():
        try:
            with sqlite3.connect(database) as connection:
                result = connection.execute("PRAGMA integrity_check").fetchone()[0]
                if result != "ok":
                    errors.append(f"database: {result}")
        except sqlite3.Error as error:
            errors.append(f"database: {error}")
    for folder in (source / "projects", source / "versions"):
        if not folder.is_dir():
            continue
        for path in folder.rglob("*.json"):
            try:
                json.loads(path.read_text("utf-8"))
            except (OSError, json.JSONDecodeError) as error:
                errors.append(f"{path}: {error}")
    if errors:
        for error in errors:
            print(f"ERROR {error}")
        raise SystemExit(1)
    counts = {
        "assets": len(list((source / "assets").glob("*"))) if (source / "assets").is_dir() else 0,
        "projects": len(list((source / "projects").glob("*.json"))) if (source / "projects").is_dir() else 0,
        "versions": len(list((source / "versions").rglob("*.json"))) if (source / "versions").is_dir() else 0,
    }
    print(json.dumps({"ok": True, **counts}, ensure_ascii=False))


def prune_jobs(args):
    database = data_root(args.data_dir) / "open-canvas-studio.sqlite3"
    if not database.is_file():
        print("0")
        return
    cutoff = datetime.datetime.now().timestamp() - max(1, args.days) * 86400
    with sqlite3.connect(database) as connection:
        cursor = connection.execute(
            "DELETE FROM jobs WHERE status IN ('success', 'failed', 'cancelled') AND created_at < ?",
            (cutoff,),
        )
    print(cursor.rowcount)


def security_audit(args):
    source = data_root(args.data_dir)
    errors = []
    warnings = []
    password = os.environ.get("OCS_ADMIN_PASSWORD", "")
    host = os.environ.get("OCS_HOST", "127.0.0.1")
    if host not in ("127.0.0.1", "localhost", "::1") and len(password) < 12:
        errors.append("公网监听时 OCS_ADMIN_PASSWORD 必须至少 12 个字符")
    elif not password:
        warnings.append("未设置 OCS_ADMIN_PASSWORD，仅适合本机开发")
    for name in (".secret", "providers.enc", "open-canvas-studio.sqlite3"):
        path = source / name
        if path.is_file() and path.stat().st_mode & 0o077:
            errors.append(f"{name} 权限过宽，应设置为 600")
    provider_file = source / "providers.enc"
    if provider_file.is_file() and not (source / ".secret").is_file():
        errors.append("providers.enc 存在但 .secret 缺失，供应商配置无法解密")
    print(json.dumps({"ok": not errors, "errors": errors, "warnings": warnings}, ensure_ascii=False))
    if errors:
        raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser(description="Open Canvas Studio maintenance utility")
    parser.add_argument("--data-dir", help="Override OCS_DATA_DIR")
    commands = parser.add_subparsers(dest="command", required=True)
    backup = commands.add_parser("backup", help="Create a consistent backup archive")
    backup.add_argument("--output", default=str(ROOT / "backups"))
    backup.set_defaults(handler=create_backup)
    verify = commands.add_parser("verify", help="Verify database and project files")
    verify.set_defaults(handler=verify_data)
    prune = commands.add_parser("prune-jobs", help="Remove old completed job records")
    prune.add_argument("--days", type=int, default=30)
    prune.set_defaults(handler=prune_jobs)
    audit = commands.add_parser("audit", help="Check deployment security settings and file permissions")
    audit.set_defaults(handler=security_audit)
    args = parser.parse_args()
    args.handler(args)


if __name__ == "__main__":
    main()
