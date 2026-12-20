/**
 * hypr.js - a stand-in for Hyprland's request socket.
 *
 * Margin asks the compositor two read-only questions, `j/clients` and `j/monitors`. The stand-in
 * answers them from files, in the shape recorded from Hyprland 0.57.1 with invented windows
 * (test/fixtures/hypr-*.json), and writes down every request it gets. It runs as a process of
 * its own, because the tests call `margin` synchronously and could not answer meanwhile.
 *
 *   const hypr = await startHypr(dir);        // dir becomes XDG_RUNTIME_DIR of the program under test
 *   hypr.requests()                           // ['j/clients', ...]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const FIXTURES = path.join(HERE, '../fixtures');

if (process.argv[2] === '--serve') {                   // the child: argv = --serve SOCKET CLIENTS MONITORS
	const [sock, clients, monitors] = process.argv.slice(3);
	const srv = net.createServer({ allowHalfOpen: true }, c => {
		let got = false;
		c.on('data', d => {
			if (got) return; got = true;
			const req = String(d);
			fs.appendFileSync(sock + '.log', req + '\n');
			const file = req === 'j/clients' ? clients : req === 'j/monitors' ? monitors : null;
			c.end(file ? fs.readFileSync(file) : 'unknown request');
		});
		c.on('error', () => {});
	});
	srv.listen(sock, () => process.send?.('ready'));
	process.on('SIGTERM', () => process.exit(0));
	process.on('disconnect', () => process.exit(0));    // the test process is gone
}

/**
 * startHypr() - run the stand-in under @rt, laid out as Hyprland lays out its runtime directory.
 * @rt: directory to use as XDG_RUNTIME_DIR.
 * @o: {clients, monitors: reply files (default: the recorded fixtures)}
 *
 * A second instance directory is written whose lock file names a process that does not exist,
 * as a compositor that crashed leaves behind.
 * Return: {rt, requests(), setClients(json), stop()}.
 */
export async function startHypr(rt, o = {}) {
	const live = path.join(rt, 'hypr', 'b1b2c3_1700000000_1'), stale = path.join(rt, 'hypr', 'a0a0a0_1600000000_1');
	fs.mkdirSync(live, { recursive: true }); fs.mkdirSync(stale, { recursive: true });
	fs.writeFileSync(path.join(stale, 'hyprland.lock'), '4194305\nwayland-1\n');
	const clients = path.join(live, 'clients.json'), monitors = path.join(live, 'monitors.json'), sock = path.join(live, '.socket.sock');
	fs.copyFileSync(o.clients || path.join(FIXTURES, 'hypr-clients.json'), clients);
	fs.copyFileSync(o.monitors || path.join(FIXTURES, 'hypr-monitors.json'), monitors);
	const child = spawn(process.execPath, [new URL(import.meta.url).pathname, '--serve', sock, clients, monitors], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
	await new Promise((resolve, reject) => { child.once('message', resolve); child.once('exit', c => reject(new Error('the Hyprland stand-in ended: ' + c))); });
	fs.writeFileSync(path.join(live, 'hyprland.lock'), `${child.pid}\nwayland-1\n`);
	return {
		rt,
		requests: () => { try { return fs.readFileSync(sock + '.log', 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } },
		setClients: list => fs.writeFileSync(clients, JSON.stringify(list)),
		stop: () => new Promise(r => { child.once('exit', r); child.kill('SIGTERM'); }),
	};
}
