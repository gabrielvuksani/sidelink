const { engines } = require('../package.json');

function assertSupportedNodeVersion(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  if (major !== 22 || minor < 12) {
    throw new Error(
      `SideLink requires Node ${engines.node}; found ${version}. Run \`nvm use\` before installing dependencies or running host commands.`,
    );
  }
}

if (require.main === module) assertSupportedNodeVersion();

module.exports = { assertSupportedNodeVersion };
