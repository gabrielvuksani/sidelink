import { openDatabase } from '../src/server/context';
import { LogService } from '../src/server/services/log-service';
import { AuthService } from '../src/server/services/auth-service';

if (process.env.SIDELINK_ADMIN_RESET_ON_BOOT === '1') {
  console.error('This command cannot change a login that exists. For a new password, see npm run auth:recover -- --help');
  process.exit(1);
}

const username = process.env.SIDELINK_ADMIN_USERNAME || process.env.SIDELINK_ADMIN_USER || 'admin';
const password = process.env.SIDELINK_ADMIN_PASSWORD || process.env.SIDELINK_ADMIN_PASS;

async function bootstrap(admin: { username: string; password: string }) {
  const { db, dbPath } = await openDatabase();
  try {
    const auth = new AuthService(db, new LogService(db));
    if (auth.isSetupComplete()) {
      console.log(`There is already a SideLink login, so nothing was changed: ${dbPath}`);
      return;
    }
    await auth.setupAdmin(admin.username, admin.password);
    console.log(`SideLink login created: ${dbPath}`);
  } finally {
    db.close();
  }
}

if (!password) {
  console.error(`Set SIDELINK_ADMIN_PASSWORD to the password you want${process.argv.includes('--require-env') ? ' (--require-env mode)' : ''}`);
  process.exit(1);
}
bootstrap({ username, password }).catch(err => {
  console.error('The login was not created:', err instanceof Error ? err.message : err);
  process.exit(1);
});
