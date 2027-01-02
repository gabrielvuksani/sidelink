import { openDatabase } from '../src/server/context';

async function main(): Promise<void> {
  const { db, dbPath } = await openDatabase();
  db.close();
  console.log(`The database is up to date: ${dbPath}`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
