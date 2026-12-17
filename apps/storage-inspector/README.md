# storage-inspector

Read-only local UI for the SQLite durability spine.

## Run

From the `sweatpants` workspace:

```bash
pnpm exec tsx packages/platform-acceptance/src/storage-spine-process.ts producer
SWEATPANTS_STORAGE_SPINE_PATH="$PWD/.tmp/storage-spine/spine.sqlite" \
  pnpm -C apps/storage-inspector dev
```

Open <http://localhost:8120>.

Set `SWEATPANTS_STORAGE_SPINE_PATH` to a compatible SQLite spine database.
The fallback resolves `apps/yo-chat/.data/yo-chat.sqlite` from the working
directory. Legacy yo-chat writes a different journal ending in `.primitive-v2`.
The inspector opens storage read-only and runs no migrations.
