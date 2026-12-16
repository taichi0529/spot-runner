# PHP を入れた AMI に PHP を入れる処理 (EC2 Image Builder の build で、install.sh の後に動かす)。Ubuntu だけで使う。
# CDK が先頭に設定 (PHP_VERSION / PHP_BUILDER_COMMIT / PHP_BUILDER_SHA256 / COMPOSER_VERSION / COMPOSER_SHA256) を足す。
# setup-php (shivammathur/setup-php) は self-hosted runner の PHP 8.3 以降を php-builder (shivammathur/php-builder) で入れる。
# 同じものを同じ引数で先に入れておけば、setup-php は PHP を入れ直さず (Found)、拡張も入っているものは有効にするだけになる
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
# php-builder の install.sh は commit とハッシュで固定する。PHP のビルド (release の <版> の tar) は作るときの最新で、
# 週 1 回の作り直しで更新を取り込む (setup-php も毎回最新を入れており、ハッシュは公開されていない)
curl -fsSL "https://raw.githubusercontent.com/shivammathur/php-builder/${PHP_BUILDER_COMMIT}/scripts/install.sh" -o /tmp/php-builder.sh
echo "${PHP_BUILDER_SHA256}  /tmp/php-builder.sh" | sha256sum -c -
# setup-php の setup_php_builder と同じ引数。ダウンロードの一時的な失敗に備えて繰り返す
for attempt in 1 2 3; do
  bash /tmp/php-builder.sh self-hosted "$PHP_VERSION" release nts && break
  ((attempt < 3)) || exit 1
  sleep 30
done
rm -f /tmp/php-builder.sh
# php-builder は php-fpm のサービスを有効にして起動する。CI のジョブは使わないので、runner の起動のたびに動かさない
systemctl disable --now "php${PHP_VERSION}-fpm"
# setup-php が self-hosted runner で毎回入れる前提のパッケージ (self_hosted_helper)
apt-get -q install -y apt-transport-https ca-certificates curl file make jq unzip autoconf automake gcc g++ gnupg

# composer (setup-php の tools: composer は自分で最新を落とすが、setup-php を使わないジョブでも使えるようにする)
curl -fsSL "https://getcomposer.org/download/${COMPOSER_VERSION}/composer.phar" -o /usr/local/bin/composer
echo "${COMPOSER_SHA256}  /usr/local/bin/composer" | sha256sum -c -
chmod 755 /usr/local/bin/composer
