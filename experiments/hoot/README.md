# Hoot pull-based workflow spike

The Scheme interpreter yields effect requests and resumes with host replies.
The Docker build follows Debian sid. Check [versions.txt](versions.txt) before
comparing results. Generated files live under `runtime/`.

## Reproduce

From this directory:

```sh
sh build.sh
node verify-node.cjs
node interrupt-probe.cjs
../../apps/yo-workflow/node_modules/.bin/workerd serve workerd.capnp
# In another terminal:
curl --fail http://127.0.0.1:8124
```

## Restricted interpreter and fuel metering

```sh
sh build-restricted.sh
node verify-restricted.cjs
../../apps/yo-workflow/node_modules/.bin/workerd serve restricted-workerd.capnp
# Another terminal:
curl --fail http://127.0.0.1:8125
```

## Journal integration

The spike uses the existing yo-workflow workspace dependencies rather than adding
a monorepo package. Create this local link once if absent:

```sh
ln -s ../../apps/yo-workflow/node_modules node_modules
sh build-journal.sh
pnpm test
pnpm exec tsc --noEmit
```

This last probe runs in Node. The workerd checks above cover the interpreters only.
