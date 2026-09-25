#!/usr/bin/env python3
"""Build a single-root Agent Plugins archive; no network, secrets or dependency folders."""
import argparse
import json
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZipFile, ZIP_DEFLATED

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--endpoint', help='Actual approved HTTPS MCP endpoint; omit for the skills-only package')
parser.add_argument('--output', type=Path, default=Path.cwd() / 'obsidian-vault-assistant.zip')
args = parser.parse_args()
root = Path(__file__).resolve().parents[1] / 'plugin-template'
manifest = json.loads((root / 'plugin.json').read_text())
name = manifest['name']
endpoint = None
if args.endpoint:
    u = urlsplit(args.endpoint)
    if u.scheme != 'https' or not u.hostname or u.username or u.password or u.query or u.fragment:
        parser.error('Use a real HTTPS MCP endpoint without URL credentials, query secrets or fragments.')
    if u.hostname in ('localhost', '127.0.0.1', '::1') or u.hostname.endswith(('.example', '.invalid', '.test')) or u.hostname in ('example.com', 'example.org', 'example.net'):
        parser.error('A placeholder or loopback URL is not a hosted MCP endpoint.')
    endpoint = {'$schema': 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
                'mcpServers': {'obsidian-vault': {'type': 'streamable-http', 'url': args.endpoint}}}
args.output.parent.mkdir(parents=True, exist_ok=True)
with ZipFile(args.output, 'x', ZIP_DEFLATED) as archive:
    for p in sorted(root.rglob('*')):
        if p.is_symlink():
            raise ValueError('Symlinks may not be packaged')
        if p.is_file():
            archive.write(p, f'{name}/{p.relative_to(root).as_posix()}')
    if endpoint:
        archive.writestr(f'{name}/mcp.json', json.dumps(endpoint, ensure_ascii=False, indent=2) + '\n')
print(args.output.resolve())
