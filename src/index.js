import { loadConfig } from './config.js';
import { openDatabase } from './database.js';
import { createDistributorServer } from './server.js';

const config = loadConfig();
const database = await openDatabase(config.databasePath);
const server = createDistributorServer({ database, config });

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  server.close((error) => {
    database.close();
    if (error) {
      process.stderr.write('Distributor shutdown failed: ' + error.message + '\n');
      process.exitCode = 1;
    }
  });

  process.stderr.write('Distributor received ' + signal + '; shutting down.\n');
}

server.on('error', (error) => {
  process.stderr.write('Distributor server error: ' + error.message + '\n');
  process.exitCode = 1;
  database.close();
});

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

server.listen(config.port, config.host, () => {
  process.stdout.write(
    'Distributor listening on http://' + config.host + ':' + config.port + '\n',
  );
});
