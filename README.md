# spot-runner

Ephemeral GitHub Actions self-hosted runners on AWS (EC2, Spot first), as an AWS CDK (TypeScript) construct library.

[日本語](README.ja.md)

> [!NOTE]
> The package is not published to npm yet, so `npm install spot-runner` does not work today. Until it is, install it from a tarball built in a clone of this repository (see [Installing before the package is on npm](#installing-before-the-package-is-on-npm)). Until then, a package under that name on npm is not this one: do not install it. The API and the configuration may still change.

## How it works

- A GitHub App sends `workflow_job` webhooks to a Lambda function (Function URL). Requests whose signature (`X-Hub-Signature-256`) does not match are rejected with 401.
- For each queued job, a Step Functions execution gets a JIT config (a one-time runner registration) and starts one EC2 instance for that job (Spot first, then On-Demand). The AMI and the size are chosen by the `runs-on` label (`[self-hosted, <projectName>-ec2-<image>]`).
- The AMIs are built by EC2 Image Builder, or you bring your own AMI.
- Every runner runs one job and goes away (ephemeral).

- Also included: a reaper that cleans up leftover runners, automatic re-runs of jobs that failed because of a Spot interruption, CloudWatch alarms with an SNS topic, and cost allocation tags.
- One stack serves one repository. Organization runners are not supported yet.

## Security: do not use with public repositories

**Do not register these runners to a public repository.** Anyone can open a pull request from a fork and choose `runs-on` in it, so their code would run on your AWS account (on EC2 with root and Docker, with outbound network access).

- Use the runners only for private repositories.
- In the repository settings (Settings → Actions → General), require approval before workflows from fork pull requests run, for all outside contributors.
- The webhook only handles jobs of the repository in the config (the listed repositories with `repos`), and the GitHub App should be installed only on those repositories.

## Requirements

- Node.js 24 or later
- An AWS account and credentials for it (an AWS CLI profile in the examples below: `--profile <profile>`)
- AWS CLI v2 (used by `spot-runner create-github-app` and the commands in this README)
- `aws-cdk-lib` 2.224.0 or later and `constructs` 10 in your CDK app (peer dependencies). esbuild and Docker are not needed: the Lambda functions are bundled in the package
- `cdk bootstrap` in the account and region you deploy to (shown below)

## Getting started

### 1. Install

Create a CDK app (TypeScript) and add the package:

```bash
mkdir my-runner && cd my-runner
npx cdk init app --language typescript
npm install spot-runner
```

#### Installing before the package is on npm

In a clone of this repository, build a tarball (`npm pack` writes `spot-runner-<version>.tgz`):

```bash
npm ci
npm run build
npm pack
```

Then install it in your app:

```bash
npm install <path-to-clone>/spot-runner-<version>.tgz
```

### 2. Write the app

Replace `bin/my-runner.ts` (made by `cdk init`) with the following, and change `github.owner` and `github.repo` to your repository (and the stack name and region if you like). You can delete the stack in `lib/` and the test in `test/` that `cdk init` made.

```ts
#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { RunnerStack } from 'spot-runner';

const app = new App();
new RunnerStack(app, 'MyRunner', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-west-2' },
  config: {
    github: { owner: 'my-org', repo: 'my-repo' }, // the repository to register the runners to
  },
});
```

`github` is the only required setting. The stack name (`MyRunner`) is also the `projectName` used in the labels and tags unless you set `projectName`. The region comes from `env.region` of the stack. See [Configuration](#configuration) for everything else.

Check that it synthesizes (no AWS credentials needed for this example):

```bash
npx cdk synth
```

### 3. Deploy

```bash
npx cdk bootstrap --profile <profile>
npx cdk deploy --profile <profile>
```

The first deploy builds the AMIs and takes 20 to 30 minutes longer.

### 4. Create the GitHub App

After the deploy, create a GitHub App for the stack with the command in the package. Create one App per stack: the webhook URL is different for each stack.

```bash
npx spot-runner create-github-app --profile <profile> --stack MyRunner --region us-west-2
```

`--stack` is the stack name and `--region` is the `env.region` of the stack (`npx spot-runner --help` lists the commands). The command:

1. Reads the webhook URL, the secret names, the repository and the `projectName` from the stack outputs
2. Opens the GitHub App creation page in your browser. If `github.owner` is a personal account, sign in as that account; if it is an organization, sign in as an owner (or GitHub App manager) of the organization. Check the name and click **Create GitHub App**
   - Permissions: **Administration: Read and write** (register and remove runners) and **Actions: Read and write** (receive `workflow_job`, check job status, re-run jobs failed by Spot interruptions)
   - Event: **Workflow job** only. The App is private
3. Stores the App ID and the private key in the `<projectName>-github-app` secret (never in a file or a log)
4. Sets the App webhook secret to the value of `<projectName>-github-webhook` and the content type to JSON
5. Opens the installation page. Choose **Only select repositories**, select the repository (all the listed ones with `repos`) and click **Install**. The script waits until the App is installed on all of them

If the secret already holds an App ID and a private key, steps 2 and 3 are skipped, so you can run the same command again after an interruption. To start over with a new App, delete the App on GitHub and set the secret to `{"appId":"","privateKey":""}`.

The Lambda functions cache the secret for up to 5 minutes. To create the App by hand, see [Creating the GitHub App manually](#creating-the-github-app-manually).

### 5. Use the runners in workflows

```yaml
jobs:
  build:
    runs-on: [self-hosted, MyRunner-ec2-ubuntu]
```

See [Labels and sizes](#labels-and-sizes).

## Configuration

### RunnerConfig

Everything except `github` is optional. Invalid values fail at synth time with a list of errors.

| Key | Default | Description |
|---|---|---|
| `github` | (required) | `{ owner, repo }`: the repository to register the runners to. For several repositories of the same owner, `{ owner, repos: [...] }` ([Using several repositories](#using-several-repositories-githubrepos)). Without `repo` or `repos` it would mean organization runners, which are not supported yet (synth fails) |
| `projectName` | the stack name | Used in the `runs-on` labels, the resource names (secrets, SNS topic, Image Builder) and the cost allocation tags. Letters, digits and hyphens, starting with a letter, not ending with a hyphen, at most 32 characters. If it is omitted, the stack name must meet these rules. Use a different value for each stack in the same account and region |
| `architecture` | `arm64` | `arm64` or `x86_64`. The default `arm64` (Graviton) has a lower hourly price than x86_64 for the same number of vCPUs, but Docker images built in the jobs are arm64 too, and x86_64-only tools and actions do not work. Set `x86_64` if your jobs need them. If you set `ec2InstanceFamilies`, `ami` or `parentImage`, also set `architecture` to match (synth fails if it is omitted) |
| `sizes` | `['large']` | Sizes that can be chosen with the label: `large`, `xlarge`, `2xlarge`. Must include `large` (labels without a size are large) |
| `availabilityZones` | the first two AZs of the region | Exactly two AZs of `env.region` to place the runners in, e.g. `['us-west-2a', 'us-west-2d']`. Requires `env.region`. Cannot be set together with the `vpc` prop |
| `ec2Images` | `['ubuntu']` | The AMIs of the ec2 runners. See [EC2 AMIs](#ec2-amis) |
| `ec2InstanceFamilies` | depends on `architecture` (below) | Instance families for the ec2 runners in order of preference, without the size (`c7g`, not `c7g.large`). See [Instance types and Spot](#instance-types-and-spot) |
| `spot` | `true` | `true`: try Spot first and fall back to On-Demand, and re-run jobs failed by Spot interruptions. `false`: always On-Demand (and no re-run resources). Before switching from `true` to `false`, wait until no Spot runner is running and no re-run is waiting: the deploy removes the re-run resources, so their jobs are not re-run |

The default `ec2InstanceFamilies`:

| `architecture` | Families (in order) |
|---|---|
| `arm64` | `c9g`, `c8g`, `c7g`, `m9g`, `m8g`, `m7g`, `r9g`, `r8g`, `r7g` |
| `x86_64` | `c8i`, `c7i`, `m8i`, `m7i` |

The region is not a config key: set `env.region` on the stack (a config with `region` fails at synth time). `providers` was removed (the runners are always EC2); a config with `providers` fails at synth time too.

A config with every key:

```ts
new RunnerStack(app, 'MyRunner', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-west-2' },
  config: {
    github: { owner: 'my-org', repo: 'my-repo' },
    projectName: 'MyRunner',
    architecture: 'arm64',
    sizes: ['large', 'xlarge', '2xlarge'],
    availabilityZones: ['us-west-2a', 'us-west-2d'],
    ec2Images: ['ubuntu', 'al2023', { name: 'ubuntu-php85', os: 'ubuntu', php: '8.5' }],
    ec2InstanceFamilies: ['c8g', 'c7g', 'm8g', 'm7g'],
    spot: true,
  },
});
```

### Using several repositories (github.repos)

Several repositories of the same owner (a personal account or an organization) can share one stack and one GitHub App.

```ts
config: {
  github: { owner: 'my-user', repos: ['repo-a', 'repo-b'] },
},
```

- A runner is registered to the repository of its job. A repository runner only takes jobs of that repository, so the repositories do not take each other's jobs.
- The `runs-on` labels, AMIs, sizes, `spot` and the other settings are the same for every repository. Use separate stacks to change them per repository.
- The runners of all the listed repositories use the same instance role, security group and VPC. The isolation between jobs (such as turning off IMDS before the job) is the same across repositories, but use separate stacks for repositories with different levels of trust (such as ones that different people can push to).
- Up to 20 repositories. Names are compared case-insensitively, and duplicates are an error.
- Install the GitHub App on all the listed repositories. `create-github-app` waits until it is installed on all of them. Jobs of a repository that has the App but is not in the list do not start runners.
- To add a repository, first add it in the App installation settings (Configure under GitHub Settings → Applications → Installed GitHub Apps), then add it to `repos` and deploy again. Running `npx spot-runner create-github-app` again checks that the App is installed on all of them. While a listed repository does not have the App, the reaper cannot list its runners, skips the cleanup of that repository and fails (`ReaperErrorsAlarm`). The cleanup of the other repositories goes on.
- To remove a repository, wait until all its runs have finished, remove it from `repos` and deploy again, then remove it in the App installation settings. After that, the reaper does not stop its instances (they stop by themselves after their job, and the reaper stops ones that could not, 7 hours after they started). Launches that started before the deploy wait until the connection deadline (7 minutes) so that the runner can take its job, then end without launching again. Spot re-run waits end without calling GitHub.
- The runner instances and their root volumes get a tag with the repository of the job (`GitHubRepository=<owner>/<repo>`). To see the cost per repository, see [Cost allocation tags](#cost-allocation-tags).
- When changing `repo` to `repos`, make the repository in `repo` the first one in `repos`. Executions of the previous version (running during the deploy) use the first repository, so if you change it, a runner starting at that moment can be left behind and its job can stay queued (re-run that job).

### Stack props: vpc and vpcSubnets

`RunnerStack` takes two more props next to `config`:

| Prop | Default | Description |
|---|---|---|
| `vpc` | a new VPC | An existing VPC (`IVpc`), or a function `(scope) => IVpc` that imports it inside the stack. Without it, the stack creates a VPC with public subnets only in two AZs and no NAT gateway |
| `vpcSubnets` | private subnets of `vpc` if there are any, otherwise public subnets, one per AZ | The subnets to place the runners (and the AMI build instance) in. Only with `vpc` |

See [Using an existing VPC](#using-an-existing-vpc).

### Changing the stack name or projectName

Changing the stack name creates a new stack; the old one stays and must be deleted by its name (`aws cloudformation delete-stack --stack-name <old-stack-name> --region <region> --profile <profile>`). If `projectName` is omitted, the new stack also gets a new `projectName`.

Changing `projectName` (by setting it or by renaming the stack) changes more than the labels, because many names are built from it. Stop the workflows and make sure no runner is running before you deploy it.

- The labels change: update the workflows.
- The secrets `<projectName>-github-app` and `<projectName>-github-webhook` are replaced, and the old ones are deleted. The new App secret is empty and the new webhook secret has a new value, so every webhook is rejected until you set up the GitHub App again. Either:
  - Keep the old App: store its App ID and a private key in the new secret (see step 5 of [Creating the GitHub App manually](#creating-the-github-app-manually); the old key is gone with the old secret, so generate a new key on the App's settings page), then run `npx spot-runner create-github-app` to point the webhook secret at the new stack.
  - Or create a new App with `npx spot-runner create-github-app` (the secret is empty), and delete the old App on GitHub. The App name must be unique on GitHub, so if the new name would be the same as the old one, delete the old App first or change the name on the creation page.
- The SNS topic `<projectName>-alarms` is replaced: subscribe again.
- The Image Builder resources are replaced, so the ec2 AMIs are built again (the deploy takes longer). The AMIs, snapshots and SSM parameters under the old name are left behind: delete them by hand (see [Removing AMIs](#removing-amis)).
- The cost allocation tag key `<projectName>-RunnerProvider` changes: activate the new key.

Two stacks in the same account and region cannot share a `projectName` (the names above would collide). To rename the stack and keep the labels, delete the old stack first, then deploy the new stack with `projectName` set to the old value and set up the GitHub App again as above. The runners are unavailable in between. If a secret of the old stack is still scheduled for deletion, the deploy fails on the same name; delete it first with `aws secretsmanager delete-secret --secret-id <projectName>-github-app --force-delete-without-recovery --region <region> --profile <profile>` (and the same for `<projectName>-github-webhook`).

## Labels and sizes

A runner is started only for jobs whose `runs-on` is exactly `[self-hosted, <projectName>-<type>[-<size>]]` (case-insensitive):

- `<type>` is `ec2-<image name>` for each entry of `ec2Images` (e.g. `ec2-ubuntu`, `ec2-al2023`)
- Jobs with any other label added (e.g. `linux`) are ignored. Otherwise a runner started for a job with many labels could take a job with fewer labels and leave the original job behind
- The runner names `<projectName>-<type>[-<size>]-<job id>-<attempt>` are reserved for this stack (the reaper removes them); do not use them for other runners

### Runner sizes

Add the size at the end of the label. Without a size, the runner is large. Only the sizes in `sizes` can be used; jobs with other sizes get no runner and stay queued.

```yaml
jobs:
  test:
    runs-on: [self-hosted, MyRunner-ec2-ubuntu-xlarge]
  heavy:
    runs-on: [self-hosted, MyRunner-ec2-al2023-2xlarge]
```

| Size | Instance type |
|---|---|
| `large` (also without a size) | `<family>.large` (2 vCPU) |
| `xlarge` | `<family>.xlarge` (4 vCPU) |
| `2xlarge` | `<family>.2xlarge` (8 vCPU) |

- Do not put the size in a separate label (`[self-hosted, MyRunner-ec2-ubuntu, xlarge]`): such jobs are ignored, as above.
- The memory depends on the family that was launched: c is 2 GB per vCPU, m is 4 GB, r is 8 GB. With the default families it is usually c. If a job runs out of memory, use a larger size.
- `MyRunner-ec2-ubuntu` and `MyRunner-ec2-ubuntu-large` are both large, but they are different labels.
- Before removing a size from `sizes`, remove its labels from the workflows. Jobs of that size that arrive during the deploy fail to launch.
- Larger sizes use the vCPU quotas faster. When the Spot quota is reached, runners are started On-Demand; when the On-Demand quota is reached too, jobs are left without a runner. Check the quotas of your account and region before using large sizes (the first command shows EC2 Spot, the second EC2 On-Demand, both for standard instances):
  ```bash
  aws service-quotas get-service-quota --service-code ec2 --quota-code L-34B43A08 --region <region> --profile <profile>
  aws service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A --region <region> --profile <profile>
  ```

## Runners

- Jobs cannot use the instance role (the runner disables access to it before running a job). Jobs that use AWS should assume a role with OIDC.
- After the launch, the orchestrator waits about 7 minutes for the runner to connect to GitHub. If it does not, the registration is removed and the runner is started once more with a new registration. If that fails too, the execution fails.
- A runner that gets no job for 30 minutes stops by itself (for example, when the job was cancelled or taken by another runner).
- A redelivered webhook does not start a second runner (the execution name is fixed per job and attempt). To start a failed launch again, redeliver the webhook from the GitHub App (Advanced → Recent Deliveries) or re-run the workflow.
- When a Spot instance is interrupted, its job fails and is re-run automatically (see [Re-running jobs failed by Spot interruptions](#re-running-jobs-failed-by-spot-interruptions)).
- One instance per job. The instance shuts down and is terminated after the job, and also when anything fails. It always stops 7 hours after the launch, so longer jobs cannot run.
- The root volume is 30 GB gp3, encrypted, for every size. If the account's default EBS encryption key is a customer managed key, give the state machine role permission to use that key (e.g. `kms:CreateGrant`).
- Jobs can use `sudo`, Docker, git and the AWS CLI. libatomic (needed by some Node.js builds such as standalone pnpm) is installed. Other tools of the GitHub-hosted runners (Node.js, Python versions and so on) are not: install them with `actions/setup-node` and similar actions.
- The package lists are from the time the AMI was built (up to a week old), so run `sudo apt-get update` before `apt-get install`, as on the GitHub-hosted runners. On Amazon Linux 2023, use `dnf`.
- A job starts about 1 minute after it is queued (instance and OS boot).
- The user data starts the runner as the systemd unit `github-runner.service` and waits until it ends, so cloud-init does not finish while the runner runs. `cloud-init status --wait` and `systemctl is-system-running --wait` in a job never finish.
- Instances and volumes are tagged `Project=<projectName>` and `<projectName>-RunnerProvider=ec2`.

## EC2 AMIs

### Images built by the stack (ec2Images)

Each entry of `ec2Images` is an AMI and a label (`<projectName>-ec2-<name>`). The short form is the OS name:

```ts
ec2Images: ['ubuntu', 'al2023'],
```

- `ubuntu`: Ubuntu 24.04
- `al2023`: Amazon Linux 2023

The long form:

```ts
ec2Images: [
  'ubuntu',
  { name: 'ubuntu-php85', os: 'ubuntu', php: '8.5' },
  // the script files must exist (synth fails otherwise)
  { name: 'tools', os: 'al2023', installScript: 'install-tools.sh', testScript: 'test-tools.sh' },
],
```

| Key | Description |
|---|---|
| `name` | The AMI name, used in the label. Lowercase letters, digits and single hyphens, at most 32 characters. Must not contain `ec2` or `fargate` between hyphens, and must not end with a size (`-large` etc.) |
| `os` | `ubuntu` or `al2023`. With `parentImage`, the OS of that image |
| `php` | A PHP version such as `8.5` (Ubuntu only). PHP is installed the same way as `shivammathur/setup-php` does on self-hosted runners (with `shivammathur/php-builder`), along with composer and the packages setup-php expects, so setup-php finds it and does not install it again. Not every extension is enabled: list the ones you use in setup-php's `extensions:`. php-fpm is stopped (`sudo systemctl start php8.5-fpm` in jobs that need it) |
| `installScript` | A bash script file run as root after the runner (and PHP) is installed, with `bash -eo pipefail`. Relative paths are resolved from the directory where cdk runs (the directory of your app's `cdk.json`). The content ends up in the CloudFormation template, so do not put secrets in it |
| `testScript` | A bash script file added to the AMI test (run on an instance started from the new AMI). If it fails, the AMI is not used |
| `parentImage` | The image to build on instead of the latest official Ubuntu 24.04 / Amazon Linux 2023: an AMI ID, an Image Builder image ARN or `ssm:<parameter name>` (only under `/imagebuilder/` or `/aws/service/`). It must match `architecture` and `os` (not checked at synth time). Its root device must be `/dev/sda1` (ubuntu) or `/dev/xvda` (al2023), 30 GB or smaller |
| `ami` | Use your own AMI as is. See [Using your own AMI](#using-your-own-ami-ami) |

Every image includes the runner, Docker, git, the AWS CLI and libatomic. Each AMI is built from one Image Builder component, which is limited to 16000 bytes; synth fails if `installScript` and `testScript` make it larger. On an Ubuntu image with PHP, about 2.8 KB is left for the two scripts. Download larger files from the script instead.

### Rebuilding

- **On deploy**: an AMI is rebuilt when its install steps, scripts, the pinned versions or `architecture` change. The AMIs are built in parallel; the deploy takes 20 to 30 minutes longer.
- **Weekly**: to pick up OS security updates, each Image Builder pipeline (`<projectName>-runner-<name>`) rebuilds the AMI every Saturday at 18:00 UTC.
- To rebuild now: `aws imagebuilder start-image-pipeline-execution --image-pipeline-arn <pipeline-arn> --region <region> --profile <profile>`.
- The AMI ID is written to the SSM parameter `/imagebuilder/<projectName>/runner/<name>`. The launch template reads it at every launch, so a new AMI is used from the next runner.
- Before an AMI is used, Image Builder starts an instance from it and checks the runner, Docker and the AWS CLI.
- After each build, old AMIs and their snapshots are deleted, keeping the one in the parameter and the newest two.
- If the weekly build fails, the parameter keeps pointing to the previous AMI and the runners keep working; `Ec2RunnerImagesFailedAlarm` goes off. The build logs are in CloudWatch Logs `/aws/imagebuilder/<projectName>-runner-<name>` (kept for a month).
- Image Builder writes the parameter outside CloudFormation. If a deploy that rebuilt an AMI fails later and rolls back, the parameter still points to the new AMI (which passed its test, so the runners work). To go back, find the previous AMI with `aws ec2 describe-images --owners self --filters Name=tag:<projectName>-RunnerImage,Values=<name> --region <region> --profile <profile>` and write it back with `aws ssm put-parameter --name /imagebuilder/<projectName>/runner/<name> --type String --data-type aws:ec2:image --overwrite --value <ami-id> --region <region> --profile <profile>`.
- The AMI build instance runs in the first runner subnet. If that AZ has no capacity, the deploy fails; try again later.
- The build instance types are 7th generation or older and are not configurable: `m7g`, `m6g`, `c7g`, `c6g`, `r7g` (`.large`) for arm64 and `m7i`, `m6i`, `c7i`, `c6i`, `m5` (`.large`) for x86_64.

### Removing AMIs

Removing an entry from `ec2Images` does **not** delete its AMIs, snapshots and SSM parameter (deleting them during the deploy would break a rollback). Deleting the stack does not delete them either. Delete them by hand after the deploy (with the `projectName` and the image name):

```bash
aws ec2 describe-images --owners self --filters Name=tag:<projectName>-RunnerImage,Values=<name> \
  --query 'Images[].ImageId' --output text --region <region> --profile <profile> |
  xargs -r -n 1 aws ec2 deregister-image --delete-associated-snapshots --region <region> --profile <profile> --image-id
aws ssm delete-parameter --name /imagebuilder/<projectName>/runner/<name> --region <region> --profile <profile>
```

After deleting the stack, use `Name=tag-key,Values=<projectName>-RunnerImage` instead of `Name=tag:<projectName>-RunnerImage,Values=<name>` to find the AMIs of every image, and delete each parameter.

### Using your own AMI (ami)

```ts
architecture: 'x86_64',
ec2Images: [
  'ubuntu',
  { name: 'custom', os: 'ubuntu', ami: 'ami-0123456789abcdef0' },
  { name: 'custom-latest', os: 'al2023', ami: 'ssm:/my-org/runner/al2023' },
],
```

- `ami` is an AMI ID or `ssm:<parameter name>`: a parameter of this account that holds the AMI ID, read at every launch. Hierarchical names start with `/`. Names starting with `aws` or `ssm` and ARNs are not accepted. Create the parameter with the data type `aws:ec2:image` before the deploy.
- Such an image is not built (no pipeline, no weekly rebuild, no cleanup). `php`, `installScript`, `testScript` and `parentImage` cannot be set with it. Built images and your own images can be mixed.
- `os` decides the root device name of the runner: `/dev/sda1` for ubuntu, `/dev/xvda` for al2023.
- Set `architecture` to the CPU of the AMI (it cannot be omitted when `ami` is set).

The AMI must provide:

- A `runner` user, and the runner extracted in `/home/runner` that can run as `runner` (`sudo -u runner /home/runner/bin/Runner.Listener --version`)
- A Docker daemon that the `runner` user can use
- The commands `aws`, `docker`, `sudo`, `pgrep`, `timeout`, `systemctl`, `systemd-run` (systemd 243 or later), `shutdown`, and `curl` 7.71 or later
- Access to IMDS
- A writable `/usr/local/bin` (the supervisor `runner-supervise` is written there at every launch, so the AMI does not need it)
- cloud-init (to run the user data as root at the first boot). Without it nothing runs, and the instance stays until the reaper removes it
- A root device that matches `os`

If something is missing, the instance writes what is missing to the console output and stops. The orchestrator only sees that the runner did not connect (about 7 minutes, twice). Read the console output:

```bash
aws ec2 get-console-output --instance-id <instance-id> --latest --output text --region <region> --profile <profile>
```

Some problems cannot be checked at launch and make the launch itself (`CreateFleet`) fail; the reason is only in the Step Functions execution history: an AMI for another architecture, a root snapshot larger than 30 GB, and AMIs encrypted with your own KMS key (the role has no permission for the key; not tested on AWS).

- Do not put the ID of an AMI built by this stack in `ami`: the cleanup deletes old AMIs.
- Anyone who can write the SSM parameter can replace the runners' AMI. Restrict write access to it.
- Keeping the runner version in your AMI up to date is your job (see [Keeping runner versions up to date](#keeping-runner-versions-up-to-date)).
- These requirements have no version of their own. A library update may make an old AMI stop booting as a runner; such changes are released as a semver major version.
- Using your own AMI has not been tested on AWS yet.

## Instance types and Spot

The ec2 runner launches the job's size (e.g. `.large`) of the families in `ec2InstanceFamilies`.

- Spot uses `capacity-optimized-prioritized`: it narrows the candidates to those with the most spare capacity, then follows the order. The order is a preference, not a guarantee, and the price is not considered.
- On-Demand (when Spot fails, or with `spot: false`) uses `prioritized`: the order as written.
- When a runner is started On-Demand while `spot` is `true`, the custom metric `SelfHostedRunner` / `OnDemandLaunches` gets 1 and `Ec2RunnerOnDemandAlarm` goes off. With `spot: false` it is not counted.
- The launched type is in the Step Functions execution history, in the output of `RunEc2Spot` / `RunEc2OnDemand`.
- List families that match `architecture` and have every size in `sizes` (`large` is always needed). Families that do not are accepted at synth time and fail at launch.
- More candidates make Spot launches more likely.

### Checking instance types in your region

The newest generations are not available in every region and AZ. Before deploying to a region, check that the candidates exist in the two AZs the runners use (`availabilityZones`, the AZs of `vpcSubnets`, or the first two AZs of the region). For the default arm64 families and `large`:

```bash
aws ec2 describe-instance-type-offerings --region <region> --profile <profile> --location-type availability-zone \
  --filters Name=instance-type,Values=c9g.large,c8g.large,c7g.large,m9g.large,m8g.large,m7g.large,r9g.large,r8g.large,r7g.large \
  --query 'InstanceTypeOfferings[].[Location,InstanceType]' --output text
```

For x86_64, use `Values=c8i.large,c7i.large,m8i.large,m7i.large`. Repeat with `.xlarge` and `.2xlarge` for the other sizes in `sizes`. When some candidates are not offered, the launch skips them and picks from the rest. When none of the candidates is offered, the launch fails: set `ec2InstanceFamilies` to families that the region offers.

The AMI build instance types (see [Rebuilding](#rebuilding)) must also exist in the first runner subnet's AZ.

Spot prices differ by AZ. To compare AZs for `availabilityZones`:

```bash
aws ec2 describe-spot-price-history --region <region> --profile <profile> --instance-types c8g.large \
  --product-descriptions Linux/UNIX --start-time <YYYY-MM-DD> \
  --query 'SpotPriceHistory[].[Timestamp,AvailabilityZone,SpotPrice]' --output text
```

`<YYYY-MM-DD>` is a date up to 90 days ago. AZ names map to different physical AZs in each account, so check in your own account.

Changing `availabilityZones` replaces the subnet in that position. If network interfaces (instances) remain in the old subnet, it cannot be deleted: the deploy succeeds, but the old subnet stays in the VPC outside the stack (and blocks deleting the VPC later). Stop the workflows and make sure no runner is running before you change the AZs.

## Using an existing VPC

```ts
import * as ec2 from 'aws-cdk-lib/aws-ec2';

new RunnerStack(app, 'MyRunner', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'us-west-2' },
  config: { github: { owner: 'my-org', repo: 'my-repo' } },
  vpc: (scope) =>
    ec2.Vpc.fromVpcAttributes(scope, 'Vpc', {
      vpcId: 'vpc-0123456789abcdef0',
      availabilityZones: ['us-west-2a', 'us-west-2b'],
      privateSubnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1'],
      privateSubnetRouteTableIds: ['rtb-0123456789abcdef0', 'rtb-0123456789abcdef1'],
    }),
});
```

- Pass a VPC from another stack, or a function that imports it inside this stack. `Vpc.fromVpcAttributes` needs no AWS credentials at synth time. `Vpc.fromLookup` needs `env` (account and region) on the stack and credentials at synth time.
- The runners must reach GitHub, the AWS APIs and the package sources. Use private subnets with a NAT, or public subnets. In subnets with no way out, the runners cannot connect to GitHub (not checked at synth time).
- In public subnets, the runners get a public IP. The AMI build instance gets one only if the subnet auto-assigns public IPv4 addresses, so turn that on (or use private subnets with a NAT). The stack warns about this with `spot-runner:imageBuildPublicIp`, and the deployment checks the setting before building each AMI: if it is off, the deployment fails within minutes with an error that says so. The check runs again when you move to another subnet or when an AMI is rebuilt. It does not run again when only the value behind the same reference changes (a `CfnParameter`, or the subnet behind an export), so the weekly rebuild can still fail in that case.
- Isolated subnets are used only when you select them explicitly, with the warning `spot-runner:isolatedSubnets` (they need a route out, such as a NAT instance).
- To silence a warning you have checked, acknowledge it after creating the stack:
  ```ts
  import { Annotations } from 'aws-cdk-lib';

  const stack = new RunnerStack(app, 'MyRunner', { /* ... */ });
  Annotations.of(stack).acknowledgeWarning('spot-runner:imageBuildPublicIp', 'The public subnets auto-assign public IPs');
  ```
- Select at most one subnet per AZ (EC2 Fleet cannot launch across subnets in the same AZ). Do not mix public and private subnets.
- When you pass two or more subnets that the VPC does not have in `vpcSubnets.subnets`, import them with `Subnet.fromSubnetAttributes` and `availabilityZone`, so that subnets in the same AZ can be detected.
- The security group of the runners denies all inbound traffic and allows all outbound traffic, so job code can reach resources in the VPC that accept traffic from the runners. Block what they should not reach on the VPC side (security groups of those resources, NACLs).
- `availabilityZones` cannot be set together with `vpc`. Choose the AZs with `vpcSubnets`.

## Keeping runner versions up to date

- The versions and hashes of the runner, the AWS CLI, composer and php-builder are pinned in the package (`lib/providers/runner-versions.ts`). The config cannot override them.
- A weekly workflow in this repository updates them with a pull request, and they are released as a new version of the package.
- To follow them, upgrade the package (`npm install spot-runner@latest`) and deploy again (`npx cdk deploy --profile <profile>`). When the versions change, the AMIs are rebuilt on the next deploy (it takes longer).
- GitHub stops accepting old runner versions, so if you do not upgrade for a long time, the runners stop working. Upgrade regularly.
- With your own AMI (`ami`), you keep the runner in the AMI up to date.

## Re-running jobs failed by Spot interruptions

When a Spot instance of this stack gets an interruption warning, a Step Functions execution waits for the job (only with `spot: true`, the default):

1. After 3 minutes, it finds the job the interrupted runner was running.
2. It checks every minute until the workflow run finishes (up to 24 hours). GitHub accepts a re-run only after the run finishes.
3. If the job ended in `failure` or `cancelled`, it re-runs the failed jobs of the run (like **Re-run failed jobs**: jobs that depend on them, and jobs that failed for other reasons, run again too). If the run has no failed jobs (only cancelled ones), it re-runs the interrupted job if it is the only cancelled one, otherwise all jobs of the run (successful jobs run again too; watch out for non-idempotent jobs such as deploys).

It does not re-run:

- Runners interrupted before taking a job, and jobs that finished before the interruption
- Runs or jobs that were deleted
- Runs that were already re-run (by another interruption or by hand)
- Runs that already reached their third attempt
- Runs that have a newer run on another commit for the same workflow, branch and event

GitHub errors do not end the wait; it tries again next time, and `SpotRerunFailedAlarm` goes off. The re-run needs **Actions: Read and write** on the GitHub App. If your App has Actions as Read-only, change it in the App settings (Permissions & events), then approve the new permission in the installation settings. Until then, re-runs fail.

## Cleanup and alarms

Every 10 minutes, the reaper Lambda cleans up the following. It does not touch runners that are running a job (and their instances), or runners that are starting (their JIT config secret exists).

- Runner registrations named `<projectName>-<type>[-<size>]-<job id>-<attempt>` whose instance is gone and whose job finished 10 minutes ago, whose job was deleted, or whose job has not started for an hour
- EC2 instances whose runner is not registered on GitHub (15 minutes after the launch), or that have not taken a job for 45 minutes. Instances running a job are not stopped, however long. Only instances with both the `<projectName>-RunnerProvider=ec2` and `RunnerName` tags are stopped; do not put these tags on other instances
- JIT config secrets older than an hour

Until the App ID and the private key are stored in the secret, the reaper only cleans up JIT config secrets. Between storing them and installing the App, the reaper cannot list the runners and `ReaperErrorsAlarm` may go off.

### Alarms

Up to 7 CloudWatch alarms. Each goes to ALARM if the event happens even once in the last 30 minutes.

| Alarm | What happened |
|---|---|
| `LaunchFailedAlarm` | Launching a runner (Step Functions execution) failed |
| `LaunchTimedOutAlarm` | Launching a runner timed out |
| `WebhookErrorsAlarm` | The webhook Lambda failed |
| `ReaperErrorsAlarm` | The reaper Lambda failed |
| `Ec2RunnerImagesFailedAlarm` | Building an AMI failed (mostly the weekly pipeline), or deleting old AMIs failed. Only when the stack builds an AMI |
| `SpotRerunFailedAlarm` | Re-running a job failed by a Spot interruption failed. Only with `spot: true` |
| `Ec2RunnerOnDemandAlarm` | A runner was started On-Demand because Spot failed. The job runs, but costs more than Spot. If it continues, check the Spot capacity and the vCPU quotas. Only with `spot: true` |

The actual alarm names are `<stack name>-<logical ID containing the name above>-<random>`. List them with:

```bash
aws cloudwatch describe-alarms --alarm-name-prefix MyRunner- --query 'MetricAlarms[].AlarmName' --region <region> --profile <profile>
```

### Notifications

The alarms notify the SNS topic `<projectName>-alarms` (stack output `AlarmTopicArn`) when they go to ALARM and back to OK. The stack creates no subscription; subscribe yourself. For example, by email (click the link in the confirmation email to activate it):

```bash
TOPIC=$(aws cloudformation describe-stacks --stack-name MyRunner --region <region> --profile <profile> \
  --query "Stacks[0].Outputs[?OutputKey=='AlarmTopicArn'].OutputValue" --output text)
aws sns subscribe --topic-arn "$TOPIC" --protocol email --notification-endpoint you@example.com --region <region> --profile <profile>
```

For Slack and others, set up a channel in Amazon Q Developer in chat applications and choose this topic.

To test a notification, set an alarm state by hand (it returns to its real state at the next evaluation):

```bash
aws cloudwatch set-alarm-state --alarm-name <alarm-name> --state-value ALARM --state-reason test --region <region> --profile <profile>
```

## Cost allocation tags

Every resource gets these tags, including the EC2 instances and EBS volumes started at run time:

| Key | Value |
|---|---|
| `Project` | `<projectName>` |
| `<projectName>-RunnerProvider` | `ec2` (the runners and the AMIs) / `shared` (webhook and other shared parts) |

The runner instances and their root volumes also get a tag with the repository of the job:

| Key | Value |
|---|---|
| `GitHubRepository` | `<owner>/<repo>` |

To group costs by them in Cost Explorer, activate them as cost allocation tags:

- In AWS Organizations, only the management account can activate them.
- The tag keys appear in billing data up to 24 hours after the tagged resources are created. Until then, activation fails with `Tag keys not found`.
- Only costs after activation are grouped. Request a backfill in the Billing console for earlier costs.

With `projectName` `MyRunner`, in the management account (the Cost Explorer API is in `us-east-1`, wherever the stack is):

```bash
aws ce list-cost-allocation-tags --tag-keys Project MyRunner-RunnerProvider --region us-east-1 --profile <profile>
aws ce update-cost-allocation-tags-status --region us-east-1 --profile <profile> --cost-allocation-tags-status \
  TagKey=Project,Status=Active \
  TagKey=MyRunner-RunnerProvider,Status=Active
```

In Cost Explorer, filter by `Project = MyRunner` and group by the `MyRunner-RunnerProvider` tag to see the cost of the runners and the shared parts.

To see it per repository, also activate `GitHubRepository` (add it to `--tag-keys` and `TagKey=` in the two commands above) and group by the `GitHubRepository` tag. Only the instances and their root volumes are split: the AMIs and the shared parts are not.

## Creating the GitHub App manually

Instead of `npx spot-runner create-github-app`:

1. Get the webhook secret:
   ```bash
   aws secretsmanager get-secret-value --secret-id <projectName>-github-webhook --query SecretString --output text --region <region> --profile <profile>
   ```
2. Create a GitHub App: for a personal account, Settings → Developer settings → GitHub Apps → New GitHub App; for an organization, the organization's Settings → Developer settings → GitHub Apps → New GitHub App
   - Webhook: Active. URL: the stack output `WebhookUrl` (the output key starts with `OrchestratorWebhookUrl`). Secret: the value from step 1
   - Repository permissions: Administration: Read and write, Actions: Read and write
   - Subscribe to events: Workflow job
   - Where can this GitHub App be installed?: Only on this account
   - If a webhook content type can be chosen, choose `application/json` (the webhook Lambda only reads JSON bodies)
3. Note the App ID on the App's settings page (General). In **Private keys** on the same page, click **Generate a private key** and download the `.pem` file
4. Install the App (Install App) only on the repository of the stack (all the listed ones with `repos`)
5. Store the App ID and the private key in `<projectName>-github-app` (storing them in the secret of another stack breaks that stack). `jq` is needed:
   ```bash
   aws secretsmanager put-secret-value --secret-id <projectName>-github-app --region <region> --profile <profile> --secret-string "$(
     jq -n --arg appId "$APP_ID" --rawfile privateKey "$PEM_FILE" '{appId: $appId, privateKey: $privateKey}')"
   ```
   Set `APP_ID` to the App ID and `PEM_FILE` to the path of the downloaded `.pem` file first (e.g. `APP_ID=123456 PEM_FILE=./my-app.private-key.pem`).

Running `npx spot-runner create-github-app` after step 5 uses the stored App: it sets the webhook secret and the JSON content type, and checks the installation.

## Deleting the stack

1. Remove the labels from the workflows and make sure no runner is running.
2. Delete the stack: `npx cdk destroy --profile <profile>`.
3. Delete the AMIs, snapshots and SSM parameters by hand (see [Removing AMIs](#removing-amis)). The Image Builder image records made by the weekly pipeline also stay (Image Builder → Images); delete them if you do not need them.
4. Delete the GitHub App on GitHub.

## Development

In a clone of this repository:

- `npm ci`, then `npm test` (builds the package into `dist/` and runs the tests)
- `npm run cdk -- <command>` runs cdk against the example app in `examples/`, which imports the construct from the source in `lib/`
- `npm run test:pack` packs the package, installs it in an empty CDK app without esbuild and Docker, and synthesizes it
- The CI of this repository does not start runners on AWS. [examples/e2e](examples/e2e/README.md) has workflow templates and steps to test a deployed stack from a separate private repository
- [docs/release.md](docs/release.md) describes versioning and publishing (in Japanese)

## License

[MIT](LICENSE)
