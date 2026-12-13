import { FRAMEWORK_IDS, FrameworkCapabilities, FrameworkId, RunResult } from '../../types';
import { RunnerOptions, TestRunner } from '../../TestRunner';
import { FrameworkAdapter, FrameworkFamily } from './FrameworkAdapter';
import { GoRunner } from '../../GoRunner';
import { hasGoTestFiles, isGoModule } from '../go/goModules';
import { goFor } from '../go/goToolchain';
import { createLogger } from '../../utils/logger';

const log = createLogger('GoAdapter');

/**
 * Handles Go modules.
 *
 * Detection: a `go.mod` in the folder and a `_test.go` file in a package
 * `go test ./...` reaches. Registered below the JS and Python adapters: a
 * folder another language's framework claims stays theirs (a Go module next
 * to a package.json is added to that project's router — see frameworkRouting).
 *
 * Binary: the `go` the extension found and probed (goToolchain.ts), spawned
 * directly. Results: `go test -json` events read live from stdout.
 */
export class GoAdapter implements FrameworkAdapter {
  readonly framework: FrameworkId = FRAMEWORK_IDS.go;
  readonly family: FrameworkFamily = 'go';

  detect(projectRoot: string): boolean {
    return isGoModule(projectRoot) && hasGoTestFiles(projectRoot);
  }

  resolveBinary(projectRoot: string): string {
    const info = goFor(projectRoot);
    if (!info) {
      const msg = `[Live Test Runner] No Go toolchain is known for ${projectRoot}. Install Go (https://go.dev/dl/) or set liveTestRunner.goPath.`;
      log.error(msg);
      throw new Error(msg);
    }
    return info.go;
  }

  /** `go test` reads go.mod / go.work itself. */
  async resolveConfig(_projectRoot: string): Promise<string | undefined> {
    return undefined;
  }

  getExtraArgs(_projectRoot: string): string[] {
    return [];
  }

  /** Go writes its events to stdout; GoRunner reads them there. */
  outputFileArg(_file: string): string[] {
    return [];
  }

  parseResult(_passed: boolean, _raw: string, _stderr: string): RunResult {
    return { passed: false, numPassedTests: 0, numFailedTests: 0, numPendingTests: 0, fileResults: [], errors: ['GoRunner reads go test -json itself'] };
  }

  capabilities(_projectRoot: string): FrameworkCapabilities {
    return { results: true, nameFilter: true, listTests: true, related: true, liveStream: true, coverage: true };
  }

  createRunner(options: RunnerOptions = {}): TestRunner {
    return new GoRunner(options.command ?? '', options.logger, options.tmpDir);
  }
}
