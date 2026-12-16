import * as path from 'node:path';
import { PACKAGE_ROOT } from '../assets';

/** runner の中で動かすスクリプト (runner/) */
export const RUNNER_DIR = path.join(PACKAGE_ROOT, 'runner');

/**
 * runner の中で使うソフトウェアの版とハッシュ。AMI に入れる。
 * GitHub は古い runner を受け付けなくなるので、新しい版が出たらまとめて上げる
 * (runner: https://github.com/actions/runner/releases のリリースノートに SHA-256 がある)
 */
export const RUNNER_VERSION = '2.338.0';
export const RUNNER_TARBALL_SHA256 = {
  x64: 'af4b794c1bc41d73d40535e3fe092a39f9679cd8d965954c2aca25a05ca41d32',
  arm64: '628b4a7258487b80c1d3c221095a7ded349f5ae0175fd3dfab708d07428f041b',
} as const;

export const AWS_CLI_VERSION = '2.37.11';
/** uname -m ごとの AWS CLI の zip の SHA-256 */
export const AWS_CLI_SHA256 = {
  x86_64: '41e1cf5e301ed04ece2ca3c2d8bdf6c3584e8b67292269689cc3e80f97de71ea',
  aarch64: '759f4c75c832c171ce1401a956c5b6c9fe932c311e36786344641bd76adaf08a',
} as const;

/** ジョブが来ないまま、この時間たった runner は自分で止まる (runner/supervise.sh) */
export const RUNNER_IDLE_TIMEOUT_SECONDS = 30 * 60;

/** PHP を入れた AMI の composer (https://getcomposer.org/download/ に SHA-256 がある) */
export const COMPOSER_VERSION = '2.10.3';
export const COMPOSER_SHA256 = '7a2d379d5b8ffdaa028580ef26494c36d2feef4b178d3dd1473a4dbc5e17c8d6';

/**
 * PHP を入れた AMI に PHP を入れる php-builder の install.sh (setup-php が self-hosted runner で使うもの)。
 * setup-php は毎回 release の最新の install.sh を使うので、ずれたら上げる (https://github.com/shivammathur/php-builder/commits/main/scripts/install.sh)
 */
export const PHP_BUILDER_COMMIT = '6ded9a19e2a2b2db49d35b45e4dd2746c55f96d6';
export const PHP_BUILDER_SHA256 = '8a19e4c714bbcf602f77705953bc8ada7ddd427537c8146b69dbd42966c0ef5d';
