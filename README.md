# NuBloxSQL

**Definition-first restart — 18 October 2026**

**NuBloxSQL is a proprietary, vendor-aware database technology platform built around a universal native Driver, with Shell and Workbench applications for the entire database lifecycle.**

The product definition remains under founder review. The repository now includes an **experimental independent first-party native MySQL Driver slice**, not a finished universal platform. Earlier implementations remain in protected/historical archives.

- [NuBloxSQL product definition — founder review draft](docs/PRODUCT.md)
- [Universal native Driver blueprint — design proposal](docs/DRIVER.md)
- [Experimental MySQL Driver package](packages/driver/README.md)
- [Performance and soak qualification](tools/qualification/README.md)
- [Commercial release readiness register](docs/RELEASE.md)
- [External MySQL assurance pack and assessor RFQ](docs/assurance/README.md)
- [Security reporting and support status](SECURITY.md)
- [Implementation archives](docs/ARCHIVES.md)
- [Proprietary software licence](LICENSE)

**Current status:** An experimental MySQL 8.4 native client is implemented and validated by tests as detailed in its package README. No production-grade universal Driver, Shell, Workbench or multi-vendor release is claimed. Historical releases are unchanged.

## Local development (macOS, Linux, Windows)

Use Node.js 22 or later and npm from the repository root. The workspace
lockfile pins TypeScript 5.9.3 and the Node.js 22 type definitions. Do not
install a separate compiler or type package to fix editor diagnostics.

```bash
git status
npm ci --include=dev
npm ls typescript @types/node --all
npm run build
npm test
npm run release:verify
```

When updating an existing checkout, first preserve any local changes,
switch to `main` and use `git pull --ff-only origin main`. Repeat the
locked install if dependencies or the lockfile change. Including dev
dependencies explicitly prevents a production npm configuration from
omitting the compiler and Node types.

### VS Code TypeScript diagnostics

Open the repository root as a workspace. With a driver TypeScript file open,
use the command palette's **TypeScript: Select TypeScript Version** command
and select **Use Workspace Version**, then run **TypeScript: Restart TS Server**.
The editor should use the installed workspace TypeScript 5.9.3 rather than
a different bundled/global compiler.

The driver explicitly includes `"types": ["node"]` in its tsconfig.
TypeScript 6.0 changed the default type-discovery behaviour; this declaration
avoids relying on the older automatic inclusion of visible type packages.
This is not a compiler-version upgrade. See the official
[TypeScript 6.0 release notes](https://www.typescriptlang.org/docs/handbook/release-notes/typescript-6-0.html)
and [VS Code TypeScript documentation](https://code.visualstudio.com/docs/typescript/typescript-transpiling).

If VS Code reports TS2591 for `node:async_hooks` or TS2503 for
`NodeJS`, run the locked install and build above first. A successful
build with remaining editor diagnostics indicates a local editor/project
resolution issue rather than a failing workspace compiler. Do not change
native driver imports, suppress errors, delete the lockfile or upgrade the
compiler just to remove those diagnostics.

Copyright (c) 2026 Stephen J T Spittal. All rights reserved.
