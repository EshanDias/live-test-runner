import * as fs from 'fs';
import * as path from 'path';
import { goCoverageSetup, goSkipsDir } from '@live-test-runner/runner';
import { IProjectConfig } from './IProjectConfig';
import { CoverageScope } from '../coverage/coverageScope';

/**
 * A Go module's config: `go.mod` (and the `go.work` above it, if any). Go
 * reads them itself; this is the file for the log and for "config saved →
 * restart".
 *
 * Coverage: what counts is what the project's own coverage command measures
 * (GoRunner reads its flags — goCoverageSetup); Go reports exactly those
 * packages, untested ones at 0, so the scope only leaves out what Go never
 * instruments (test files, generated test mains) and folders `go test ./...`
 * skips. No source scan of our own (`includesUntouched: false`).
 */
export class GoProjectConfig implements IProjectConfig {
  async get(projectRoot: string): Promise<string | undefined> {
    const mod = path.join(projectRoot, 'go.mod');
    return fs.existsSync(mod) ? mod : undefined;
  }

  async coverageScope(projectRoot: string): Promise<CoverageScope | undefined> {
    const setup = goCoverageSetup(projectRoot);
    return {
      source: setup.source
        ? `the project's coverage command (${setup.source}${setup.coverpkg ? `: -coverpkg=${setup.coverpkg}` : ''})`
        : 'go test -cover (each package by its own tests)',
      includesUntouched: false,
      isDefault: false,
      counts: (fp) => {
        if (!fp.endsWith('.go') || fp.endsWith('_test.go')) { return false; }
        const rel = path.relative(projectRoot, fp);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) { return false; }
        return !path.dirname(rel).split(/[\\/]/).some((part) => part !== '.' && goSkipsDir(part));
      },
    };
  }

  /** Saving a `.go` file reruns the tests that use it. */
  async sourceExtensions(): Promise<string[]> {
    return ['go'];
  }

  reset(): void { /* read fresh every call */ }
}
