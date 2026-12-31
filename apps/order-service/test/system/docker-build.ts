import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(__dirname, '../../../..');
const BUILD_OUTPUT_TAIL_LINES = 30;

/**
 * Built with the Docker CLI, not testcontainers: its build resolves once Docker's output ends even
 * when a step failed, which leaves the tag on the previous image and the test on old code. BuildKit
 * is forced on, since some Dockerfiles use `COPY --chmod`.
 */
export async function buildImage(dockerfile: string, tag: string): Promise<void> {
  try {
    await execFileAsync('docker', ['build', '--quiet', '--file', dockerfile, '--tag', tag, '.'], {
      cwd: REPO_ROOT,
      env: { ...process.env, DOCKER_BUILDKIT: '1' },
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    const { stderr } = error as { stderr?: string };
    const tail = (stderr ?? '').trim().split('\n').slice(-BUILD_OUTPUT_TAIL_LINES).join('\n');
    throw new Error(`docker build of ${tag} from ${dockerfile} failed:\n${tail}`, { cause: error });
  }
}
