# Contributing to NanoMesh

First off, thank you for taking the time to contribute to NanoMesh! Projects like this thrive because of community members and open-source contributors like you.

## Code of Conduct

By participating in this project, you agree to abide by our [Code of Conduct](CODE_OF_CONDUCT.md).

## Getting started

Use Node.js 22.12.0 or later and npm. For browser inference changes, test with a browser and device that support the model's WebGPU or Wasm requirements.

1. Fork and clone the repository, then run `npm ci` from the cloned root. The project scripts use the lockfile's Wrangler version.
2. Follow the [local development guide](../DEPLOY.md#local-worker-setup) to copy the example config, set local secrets and apply migrations to local D1.
3. Run the checks relevant to your change.

   ```bash
   npm run typecheck:all
   npm run lint
   npm run format:check
   node scripts/check-browser-dependencies.mjs --advisories
   npm test
   ```

## Development Workflow & Branching Strategy

1. **Create a Feature Branch**:
   Create a branch off the latest `master`:
   ```bash
   git checkout -b feat/your-feature-name
   # or
   git checkout -b fix/issue-description
   ```

2. **Commit Messages**:
   Keep commit subjects concise, descriptive, and free of internal tracking or audit IDs. We recommend [Conventional Commits](https://www.conventionalcommits.org/) prefixes when applicable:
   - `feat(...)`: A new feature or capability
   - `fix(...)`: A bug fix or patch
   - `docs(...)`: Documentation only changes
   - `perf(...)`: Performance optimization
   - `refactor(...)`: Code refactoring without behavioral change
   - `test(...)`: Adding or updating test suites
   - `chore(...)`: Maintenance, build pipeline, or tooling updates

3. **Pull Request Guidelines**:
   - Ensure your branch is rebased onto the latest `master`.
   - Record the local checks and affected flows you verified.
   - Fill out the provided [Pull Request Template](PULL_REQUEST_TEMPLATE.md).
   - Ensure atomic transactions and fail-closed security properties for any credit settlement or gateway routing changes.
