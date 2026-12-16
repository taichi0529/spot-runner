# End-to-end tests on AWS

[日本語](README.ja.md)

Workflow templates that check, on a real AWS account, that a deployed stack starts working runners. Copy them into a separate **private** test repository and run them there.

Do not put them in a public repository (see [Security](../../README.md#security-do-not-use-with-public-repositories)). For the same reason, this repository's own CI does not use them: it runs on GitHub-hosted runners only, and no stack has this repository as its target.

| Template | Runs on | What it checks |
|---|---|---|
| [`e2e-ec2.yml`](e2e-ec2.yml) | `<projectName>-ec2-<image>[-<size>]`, for every image and size you pass | The AMI, the tools, the size, Docker, that jobs cannot use the instance role, and PHP with setup-php |
| [`e2e-spot-rerun.yml`](e2e-spot-rerun.yml) | `<projectName>-ec2-<image>` | That a job failed by a Spot interruption is re-run automatically (with AWS FIS) |

Both are `workflow_dispatch` only: they test a stack that is already deployed, not the code of a pull request.

## What the templates check

`e2e-ec2.yml`, for each image and size:

| Step | Check |
|---|---|
| OS | `/etc/os-release` matches the image's `os` (`ubuntu`, or `amzn` for `al2023`). Skipped for your own AMIs (`"ami": true`): their `os` only decides the root device name |
| Tools | `aws` works. Except on your own AMIs: `git` and passwordless `sudo` work, and `actions/checkout` fetched the repository with git |
| Libraries | `libatomic.so.1` is installed (needed by some Node.js builds such as standalone pnpm). Skipped for your own AMIs |
| Apt cache | Ubuntu: the package sources are the EC2 mirrors, the first `apt-get install` does not rebuild the cache, and the cache has both the primary and the security lists. Skipped for your own AMIs |
| Architecture | `uname -m` is the `arch` input |
| Size | `nproc` is the vCPUs of the label's size (2, 4 or 8) |
| Docker | `docker run` works |
| Runner unit | The runner runs in its own systemd unit (`github-runner.service` with `KillMode=mixed`, `After=network-online.target` and `OOMPolicy=continue`), not in cloud-init's, so a shutdown (such as a Spot interruption) stops it before the network |
| Instance role | IMDS is disabled, no instance role credentials are left in the cloud-init data (read with `sudo`; on your own AMIs without passwordless `sudo`, skipped with a warning), and the SSM Agent is not running |
| PHP | Images with `php`: the PHP version and composer are installed, `shivammathur/setup-php` uses the installed PHP instead of installing it again (the binary's ctime does not change), and the extension it enables (`opentelemetry`) is loaded |

`e2e-spot-rerun.yml`: the first attempt waits on an ec2 runner until you interrupt it with AWS FIS. The stack re-runs the failed job, and the second attempt checks that `GITHUB_RUN_ATTEMPT` is 2.

## Steps

The commands use the shell variables below. Set them to your values first, and run every command in the same terminal (they stay set after `cd`).

```bash
PROFILE=<profile>
REGION=us-west-2
PROJECT=MyRunnerE2e
REPO=my-org/my-runner-e2e
SPOT_RUNNER_DIR=<path-to-spot-runner>
```

| Variable | Value |
|---|---|
| `PROFILE` | The AWS CLI profile |
| `REGION` | The region of the stack |
| `PROJECT` | The stack name. It is also the `projectName` (the app below does not set `projectName`) |
| `REPO` | The private test repository (`<owner>/<name>`) |
| `SPOT_RUNNER_DIR` | The path to a clone of this repository |

### 1. Before you start

- Node.js 24 or later, AWS CLI v2, [GitHub CLI](https://cli.github.com/) (`gh auth login`) and `jq`.
- GitHub-hosted runners must be available to the test repository: each workflow first checks its inputs on `ubuntu-latest` (a few minutes of your Actions minutes) and runs nothing else if that job cannot start.
- Use a **new stack name** that no other stack in the account and region uses. Do not deploy the test config to a stack that runs your real CI, and do not destroy one.
- The test costs money: the AMI builds (one per image), an instance per job, and the Spot test keeps one instance for up to 25 minutes. Delete everything at the end (step 9).
- Check the vCPU quotas if you test larger sizes (see [Runner sizes](../../README.md#runner-sizes)).

### 2. Create a private test repository

```bash
gh repo create "$REPO" --private --add-readme
```

Use this repository only for the test. It must stay private: the runners run any code in its workflows.

### 3. Deploy a new stack

Create a CDK app and install the package as in [Getting started](../../README.md#getting-started) (steps 1 to 3), with a config that has every image and size you want to check. For example:

```ts
#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { RunnerStack } from 'spot-runner';

const app = new App();
new RunnerStack(app, 'MyRunnerE2e', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-west-2' },
  config: {
    github: { owner: 'my-org', repo: 'my-runner-e2e' },
    sizes: ['large', 'xlarge', '2xlarge'],
    ec2Images: ['ubuntu', 'al2023', { name: 'ubuntu-php85', os: 'ubuntu', php: '8.5' }],
  },
});
```

Write the same values as the variables: the stack name (`PROJECT`), `region` (`REGION`), and `owner` and `repo` (`REPO`). Run the commands in the directory of the app:

```bash
npx cdk bootstrap --profile "$PROFILE"
npx cdk deploy "$PROJECT" --profile "$PROFILE"
```

- To test `x86_64`, add `architecture: 'x86_64'` and pass `arch=x86_64` below (the default is `arm64`).
- To test your own AMI, add an entry with `ami` and the `architecture` of that AMI (see [Using your own AMI](../../README.md#using-your-own-ami-ami)) and pass it with `"ami": true` below.
- The Spot test needs `spot` to be `true` (the default).

### 4. Create the GitHub App

```bash
npx spot-runner create-github-app --profile "$PROFILE" --stack "$PROJECT" --region "$REGION"
```

Install the App only on the test repository. See [Create the GitHub App](../../README.md#4-create-the-github-app).

### 5. Copy the workflows

The templates are in `examples/e2e/` of this repository (they are not in the npm package). From a clone of this repository:

```bash
gh repo clone "$REPO"
cd "${REPO#*/}"
mkdir -p .github/workflows
cp "$SPOT_RUNNER_DIR"/examples/e2e/e2e-*.yml .github/workflows/
git add .github/workflows
git commit -m 'Add the runner E2E workflows'
git push
```

`gh workflow run` needs the workflows on the default branch, so push them there.

### 6. Run the ec2 test

The inputs:

| Input | Value |
|---|---|
| `project` | The `projectName` of the stack (the stack name unless you set `projectName`) |
| `arch` | `aarch64` (the default `arm64`), or `x86_64` for `architecture: 'x86_64'` |
| `images` | A JSON array with one object per `ec2Images` entry to check: `name` (the entry's name; the OS name for the short form), `os` (`ubuntu` or `al2023`), `php` (the version, if the entry has `php`) and `"ami": true` (if the entry has `ami`) |
| `sizes` | A JSON array of the label sizes to check: `""` (the label without a size), `large`, `xlarge`, `2xlarge`. Only sizes in the stack's `sizes` work |

Every image runs with every size, so the example below starts 12 runners. Pass fewer to save time and quota.

Start the workflow, wait for the new run to appear (a run newer than the last one before the dispatch), and watch it until every job has passed:

```bash
LAST=$(gh run list -R "$REPO" --workflow e2e-ec2.yml --limit 1 --json databaseId --jq '.[0].databaseId // 0') &&
gh workflow run e2e-ec2.yml -R "$REPO" \
  -f project="$PROJECT" \
  -f arch=aarch64 \
  -f images='[{"name": "ubuntu", "os": "ubuntu"}, {"name": "al2023", "os": "al2023"}, {"name": "ubuntu-php85", "os": "ubuntu", "php": "8.5"}]' \
  -f sizes='["", "large", "xlarge", "2xlarge"]' &&
  until RUN_ID=$(gh run list -R "$REPO" --workflow e2e-ec2.yml --limit 1 --json databaseId \
    --jq ".[0].databaseId | select(. > $LAST)") && [ -n "$RUN_ID" ]; do sleep 5; done &&
  gh run watch "$RUN_ID" -R "$REPO" --exit-status
```

A job that stays queued means no runner was started for its label. Check the label against the stack (`projectName`, `ec2Images`, `sizes`) and the stack's Step Functions executions.

### 7. Run the Spot interruption re-run test

The first attempt of `e2e-spot-rerun.yml` waits 25 minutes on an ec2 runner. While it waits, send a Spot interruption to that instance with AWS FIS (`aws:ec2:send-spot-instance-interruptions`). The job fails, and a few minutes after the run finishes, the stack re-runs it. The second attempt passes at once.

Also set the account ID (the other variables were set at the start of the steps):

```bash
ACCOUNT=$(aws sts get-caller-identity --query Account --output text --profile "$PROFILE")
```

**Create the IAM role for FIS** (once). It can send interruptions only to instances tagged `Project=$PROJECT`:

```bash
aws iam create-role --role-name "$PROJECT-fis" --profile "$PROFILE" \
  --assume-role-policy-document "$(jq -n --arg account "$ACCOUNT" '{
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow",
      Principal: {Service: "fis.amazonaws.com"},
      Action: "sts:AssumeRole",
      Condition: {StringEquals: {"aws:SourceAccount": $account}}
    }]
  }')"
aws iam put-role-policy --role-name "$PROJECT-fis" --policy-name spot-interruptions --profile "$PROFILE" \
  --policy-document "$(jq -n --arg project "$PROJECT" --arg region "$REGION" --arg account "$ACCOUNT" '{
    Version: "2012-10-17",
    Statement: [
      {Effect: "Allow", Action: "ec2:DescribeInstances", Resource: "*"},
      {
        Effect: "Allow",
        Action: "ec2:SendSpotInstanceInterruptions",
        Resource: "arn:aws:ec2:\($region):\($account):instance/*",
        Condition: {StringEquals: {"aws:ResourceTag/Project": $project}}
      }
    ]
  }')"
```

**Start the workflow**:

```bash
unset RUN_ID
LAST=$(gh run list -R "$REPO" --workflow e2e-spot-rerun.yml --limit 1 --json databaseId --jq '.[0].databaseId // 0') &&
gh workflow run e2e-spot-rerun.yml -R "$REPO" -f project="$PROJECT" -f image=ubuntu &&
  until RUN_ID=$(gh run list -R "$REPO" --workflow e2e-spot-rerun.yml --limit 1 --json databaseId \
    --jq ".[0].databaseId | select(. > $LAST)") && [ -n "$RUN_ID" ]; do sleep 5; done
```

**Find the runner.** When the job's step "Wait for the Spot interruption" has started, its log shows `RUNNER_NAME=...` (open the run in the browser: `gh run view "$RUN_ID" -R "$REPO" --web`). Check that the instance is a Spot instance (without Spot capacity, it is started On-Demand and cannot be interrupted):

```bash
RUNNER_NAME=<RUNNER_NAME from the log>
aws ec2 describe-instances --region "$REGION" --profile "$PROFILE" \
  --filters "Name=tag:RunnerName,Values=$RUNNER_NAME" Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].[InstanceId,InstanceLifecycle]' --output text
```

The second column must be `spot`. If it is `None`, cancel the run (`gh run cancel "$RUN_ID" -R "$REPO"`) and start it again later.

**Send the interruption.** Create an experiment template that targets that runner, start it, wait until the experiment ends, and delete the template:

```bash
TEMPLATE_ID=$(aws fis create-experiment-template --region "$REGION" --profile "$PROFILE" \
  --query experimentTemplate.id --output text \
  --cli-input-json "$(jq -n --arg runner "$RUNNER_NAME" --arg role "arn:aws:iam::${ACCOUNT}:role/${PROJECT}-fis" '{
    description: "Interrupt the Spot runner \($runner)",
    roleArn: $role,
    stopConditions: [{source: "none"}],
    targets: {
      Runner: {
        resourceType: "aws:ec2:spot-instance",
        resourceTags: {RunnerName: $runner},
        filters: [{path: "State.Name", values: ["running"]}],
        selectionMode: "ALL"
      }
    },
    actions: {
      Interrupt: {
        actionId: "aws:ec2:send-spot-instance-interruptions",
        parameters: {durationBeforeInterruption: "PT2M"},
        targets: {SpotInstances: "Runner"}
      }
    }
  }')")
EXPERIMENT_ID=$(aws fis start-experiment --experiment-template-id "$TEMPLATE_ID" --region "$REGION" --profile "$PROFILE" \
  --query experiment.id --output text) &&
  for i in $(seq 60); do
    if STATUS=$(aws fis get-experiment --id "$EXPERIMENT_ID" --region "$REGION" --profile "$PROFILE" \
      --query experiment.state.status --output text); then
      [[ "$STATUS" == pending || "$STATUS" == initiating || "$STATUS" == running || "$STATUS" == stopping ]] || break
    fi
    sleep 10
  done
aws fis get-experiment --id "$EXPERIMENT_ID" --region "$REGION" --profile "$PROFILE" --query experiment.state
aws fis delete-experiment-template --id "$TEMPLATE_ID" --region "$REGION" --profile "$PROFILE"
```

The wait ends when the experiment ends, or after 10 minutes. The status must be `completed`. `failed`, `stopped` or `cancelled` means the interruption was not sent: the `reason` says why (for example, the role or the target). Fix it, cancel the run (`gh run cancel "$RUN_ID" -R "$REPO"`) and start again. If it is still `pending`, `initiating`, `running` or `stopping`, the wait only stopped after 10 minutes: run the `get-experiment` line again later. If `delete-experiment-template` printed an error, run it again after the experiment has ended. If `create-experiment-template` or `start-experiment` failed (`$EXPERIMENT_ID` is empty), fix the cause and run the whole block again. If `get-experiment` kept failing during the wait (for example, your credentials expired), fix that and run the last two lines again.

**Check the re-run.** The instance stops about 2 minutes after the interruption, and the first attempt fails. A few minutes after that, the second attempt starts by itself. Do not click **Re-run**: a manual re-run cannot be told apart from the automatic one.

```bash
gh run view "$RUN_ID" -R "$REPO" --json attempt,status,conclusion
```

The test passed when it shows `"attempt": 2`, `"status": "completed"` and `"conclusion": "success"`. If the re-run does not come within about 10 minutes after the first attempt failed, see [Re-running jobs failed by Spot interruptions](../../README.md#re-running-jobs-failed-by-spot-interruptions) (the App needs **Actions: Read and write**) and `SpotRerunFailedAlarm`.

### 8. Check several repositories (github.repos)

Checks that one stack and one GitHub App run jobs of two repositories, and ignore a repository that has the App but is not in the list. Set the names of a second test repository (in the list) and a third one (not in the list), both private and of the same owner as `REPO`:

```bash
REPO2=my-org/my-runner-e2e-2
REPO3=my-org/my-runner-e2e-3
```

Create them and copy the workflows into both, from the clone of this repository:

```bash
for r in "$REPO2" "$REPO3"; do
  gh repo create "$r" --private --add-readme &&
  gh repo clone "$r" &&
  mkdir -p "${r#*/}/.github/workflows" &&
  cp "$SPOT_RUNNER_DIR"/examples/e2e/e2e-*.yml "${r#*/}/.github/workflows/" &&
  git -C "${r#*/}" add .github/workflows &&
  git -C "${r#*/}" commit -m 'Add the runner E2E workflows' &&
  git -C "${r#*/}" push
done
```

First, open Configure for the App of the stack under GitHub Settings → Applications → Installed GitHub Apps, and add `REPO2` and `REPO3` to the installation. Then, in the app, change `repo` to `repos`, with `REPO` first and `REPO2` second (not `REPO3`), and deploy again from the app directory:

```ts
github: { owner: 'my-org', repos: ['my-runner-e2e', 'my-runner-e2e-2'] },
```

```bash
npx cdk deploy "$PROJECT" --profile "$PROFILE"
npx spot-runner create-github-app --profile "$PROFILE" --stack "$PROJECT" --region "$REGION"
```

`create-github-app` keeps the App and checks that it is installed on `REPO` and `REPO2` (it does not check `REPO3`). If one is missing, it opens the installation page and waits until it is installed.

Run the ec2 test on `REPO2` (one AMI and one size are enough):

```bash
LAST=$(gh run list -R "$REPO2" --workflow e2e-ec2.yml --limit 1 --json databaseId --jq '.[0].databaseId // 0') &&
gh workflow run e2e-ec2.yml -R "$REPO2" \
  -f project="$PROJECT" \
  -f arch=aarch64 \
  -f images='[{"name": "ubuntu", "os": "ubuntu"}]' \
  -f sizes='[""]' &&
  until RUN_ID=$(gh run list -R "$REPO2" --workflow e2e-ec2.yml --limit 1 --json databaseId \
    --jq ".[0].databaseId | select(. > $LAST)") && [ -n "$RUN_ID" ]; do sleep 5; done &&
  gh run watch "$RUN_ID" -R "$REPO2" --exit-status
```

Check that the runner instance got the tag of `REPO2`:

```bash
aws ec2 describe-instances --region "$REGION" --profile "$PROFILE" \
  --filters "Name=tag:Project,Values=$PROJECT" "Name=tag:GitHubRepository,Values=$REPO2" \
  --query 'Reservations[].Instances[].[InstanceId,State.Name]' --output text
```

It lists the instance (usually `terminated` by then).

Run the same test on `REPO3`. Its runner job must stay queued, because the webhook ignores repositories that are not in the list:

```bash
LAST=$(gh run list -R "$REPO3" --workflow e2e-ec2.yml --limit 1 --json databaseId --jq '.[0].databaseId // 0') &&
gh workflow run e2e-ec2.yml -R "$REPO3" \
  -f project="$PROJECT" \
  -f arch=aarch64 \
  -f images='[{"name": "ubuntu", "os": "ubuntu"}]' \
  -f sizes='[""]' &&
  until RUN_ID=$(gh run list -R "$REPO3" --workflow e2e-ec2.yml --limit 1 --json databaseId \
    --jq ".[0].databaseId | select(. > $LAST)") && [ -n "$RUN_ID" ]; do sleep 5; done
```

Wait 3 minutes, then check that the runner job is still `queued` and that no instance has the tag of `REPO3`, and cancel the run:

```bash
gh run view "$RUN_ID" -R "$REPO3" --json jobs --jq '.jobs[] | [.name, .status] | @tsv'
aws ec2 describe-instances --region "$REGION" --profile "$PROFILE" \
  --filters "Name=tag:Project,Values=$PROJECT" "Name=tag:GitHubRepository,Values=$REPO3" \
  --query 'Reservations[].Instances[].InstanceId' --output text
gh run cancel "$RUN_ID" -R "$REPO3"
```

The first command shows the runner job as `queued` (the `inputs` job is `completed`), and the second one shows nothing.

### 9. Clean up

1. Follow steps 1 to 4 of [Deleting the stack](../../README.md#deleting-the-stack): make sure every E2E run has finished or been cancelled and no runner is running, run `npx cdk destroy "$PROJECT" --profile "$PROFILE"`, delete the AMIs, snapshots and SSM parameters (after deleting the stack, find them with `"Name=tag-key,Values=${PROJECT}-RunnerImage"`), and delete the GitHub App.
2. Delete the FIS role:
   ```bash
   aws iam delete-role-policy --role-name "$PROJECT-fis" --policy-name spot-interruptions --profile "$PROFILE"
   aws iam delete-role --role-name "$PROJECT-fis" --profile "$PROFILE"
   ```
3. Delete the test repositories if you no longer need them: `gh repo delete "$REPO"` (and `"$REPO2"`, `"$REPO3"` if you made them in step 8. Needs the `delete_repo` scope: `gh auth refresh -s delete_repo`).

The secrets of the stack are scheduled for deletion, not deleted at once. To deploy a stack with the same name again soon, see [Changing the stack name or projectName](../../README.md#changing-the-stack-name-or-projectname).
