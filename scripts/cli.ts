/**
 * パッケージの CLI (package.json の bin。ビルドで dist/cli.js にまとめる)。
 *
 *   npx spot-runner <サブコマンド> [オプション]
 */
import { createGitHubApp } from './create-github-app';

const USAGE = `Usage: spot-runner <command> [options]

Commands:
  create-github-app  Create the GitHub App for a deployed RunnerStack and store its credentials

Run "spot-runner <command> --help" for the options of a command.`;

const COMMANDS: Record<string, (args: string[]) => Promise<void>> = {
  'create-github-app': createGitHubApp,
};

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (command === '--help' || command === '-h' || command === 'help') {
    console.log(USAGE);
    return;
  }
  if (command === undefined) {
    throw new Error(USAGE);
  }
  const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!run) {
    throw new Error(`Unknown command: ${command}\n${USAGE}`);
  }
  await run(args);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
