import { app, BrowserWindow, Menu, dialog } from 'electron';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

let win = null;
let serverProc = null;

const require = createRequire(import.meta.url);
const CLI = join(dirname(require.resolve('slipway/package.json')), 'dist', 'index.js');

/** The server runs under system Node (not Electron's), so native modules keep
 *  the ABI they were built for. */
function nodeBin() {
  const local = join(app.getPath('home'), '.local', 'opt', 'node', 'bin', 'node');
  return existsSync(local) ? local : 'node';
}

const stateFile = () => join(app.getPath('userData'), 'state.json');

function loadState() {
  try {
    return JSON.parse(readFileSync(stateFile(), 'utf8'));
  } catch {
    return {};
  }
}

function saveState(state) {
  writeFileSync(stateFile(), JSON.stringify({ ...loadState(), ...state }));
}

function stopServer() {
  if (serverProc?.pid) {
    try {
      process.kill(-serverProc.pid, 'SIGTERM');
    } catch {
      serverProc.kill('SIGTERM');
    }
  }
  serverProc = null;
}

function startServerFor(projectDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(nodeBin(), [CLI, '--no-open', '--port', '0'], {
      cwd: projectDir,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc = proc;
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('server did not start within 15s')), 15_000);
    proc.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const match = buffer.match(/running at (http:\/\/[\d.]+:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    proc.stderr.on('data', (chunk) => {
      buffer += chunk.toString();
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited with code ${code}:\n${buffer.slice(-800)}`));
    });
  });
}

async function openProject(projectDir) {
  stopServer();
  try {
    const url = await startServerFor(projectDir);
    saveState({ lastProject: projectDir });
    win.setTitle(`Slipway — ${projectDir}`);
    await win.loadURL(url);
  } catch (err) {
    dialog.showErrorBox('Slipway could not start', String(err.message ?? err));
  }
}

async function pickProject() {
  const result = await dialog.showOpenDialog(win, {
    title: 'Open project folder',
    properties: ['openDirectory'],
  });
  if (!result.canceled && result.filePaths[0]) await openProject(result.filePaths[0]);
}

app.whenReady().then(async () => {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    backgroundColor: '#09090b',
    icon: join(import.meta.dirname, 'icon.png'),
    title: 'Slipway',
  });

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: 'File',
        submenu: [
          { label: 'Open Project…', accelerator: 'CmdOrCtrl+O', click: pickProject },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
    ])
  );

  // CLI arg > remembered project > picker.
  const argDir = process.argv.slice(1).find((a) => !a.startsWith('-') && a !== '.' && existsSync(a) && !a.endsWith('.mjs') && !a.includes('packages/desktop'));
  const last = loadState().lastProject;
  if (argDir) await openProject(argDir);
  else if (last && existsSync(last)) await openProject(last);
  else await pickProject();
});

app.on('window-all-closed', () => {
  stopServer();
  app.quit();
});

app.on('quit', stopServer);
