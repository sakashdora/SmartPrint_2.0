import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, userInfo } from 'node:os';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));

export function defaultAgentDir(platform = process.platform, env = process.env) {
  if (platform === 'win32') return join(env.LOCALAPPDATA || '.', 'SmartPrintAgent');
  if (platform === 'darwin') return join(env.HOME || homedir(), 'Library', 'Application Support', 'SmartPrintAgent');
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'smartprint-agent');
}

const xmlEscape = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function systemdUnit({ nodePath = process.execPath, launcherPath = join(here, 'launcher.js'), dir = defaultAgentDir('linux'), portalPort = null } = {}) {
  const args = [launcherPath, '--dir', dir, ...(portalPort ? ['--portal', String(portalPort)] : [])];
  const execStart = [nodePath, ...args].map(v => `"${String(v).replace(/"/g, '\\"')}"`).join(' ');
  return `[Unit]
Description=SmartPrint Cross-Platform Print Agent
After=network-online.target cups.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=always
RestartSec=5
WorkingDirectory=${resolve(here, '..')}
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
`;
}

export function launchdPlist({ nodePath = process.execPath, launcherPath = join(here, 'launcher.js'), dir = defaultAgentDir('darwin'), portalPort = null, label = 'com.smartprint.agent' } = {}) {
  const args = [nodePath, launcherPath, '--dir', dir, ...(portalPort ? ['--portal', String(portalPort)] : [])];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map(a => `    <string>${xmlEscape(a)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key><string>${xmlEscape(resolve(here, '..'))}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEscape(join(dir, 'agent.stdout.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(join(dir, 'agent.stderr.log'))}</string>
</dict>
</plist>
`;
}

export function windowsTaskXml({ nodePath = process.execPath, launcherPath = join(here, 'launcher.js'), dir = defaultAgentDir('win32'), portalPort = null } = {}) {
  const args = [`"${launcherPath}"`, '--dir', `"${dir}"`, ...(portalPort ? ['--portal', String(portalPort)] : [])].join(' ');
  const user = (() => { try { return userInfo().username; } catch { return process.env.USERNAME || 'SYSTEM'; } })();
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>${xmlEscape(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlEscape(nodePath)}</Command><Arguments>${xmlEscape(args)}</Arguments></Exec></Actions>
</Task>
`;
}

export function installService({ platform = process.platform, dir = defaultAgentDir(platform), portalPort = null, dryRun = false } = {}) {
  mkdirSync(dir, { recursive: true });
  if (platform === 'linux') {
    const unit = systemdUnit({ dir, portalPort });
    const target = join(homedir(), '.config', 'systemd', 'user', 'smartprint-agent.service');
    if (dryRun) return { platform, target, content: unit, installed: false };
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, unit);
    try { execFileSync('systemctl', ['--user', 'daemon-reload']); execFileSync('systemctl', ['--user', 'enable', '--now', 'smartprint-agent.service']); } catch {}
    return { platform, target, content: unit, installed: true };
  }
  if (platform === 'darwin') {
    const plist = launchdPlist({ dir, portalPort });
    const target = join(homedir(), 'Library', 'LaunchAgents', 'com.smartprint.agent.plist');
    if (dryRun) return { platform, target, content: plist, installed: false };
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, plist);
    try { execFileSync('launchctl', ['unload', target], { stdio: 'ignore' }); } catch {}
    try { execFileSync('launchctl', ['load', '-w', target]); } catch {}
    return { platform, target, content: plist, installed: true };
  }
  const xml = windowsTaskXml({ dir, portalPort });
  const target = join(dir, 'smartprint-agent-task.xml');
  if (dryRun) return { platform: 'win32', target, content: xml, installed: false };
  writeFileSync(target, Buffer.from('\ufeff' + xml, 'utf16le'));
  execFileSync('schtasks.exe', ['/Create', '/TN', 'SmartPrintAgent', '/XML', target, '/F'], { windowsHide: true });
  return { platform: 'win32', target, content: xml, installed: true };
}
