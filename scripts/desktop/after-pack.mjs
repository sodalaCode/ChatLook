// Läuft nach dem Zusammenstellen der App und vor dem Signieren bzw. Verpacken.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { rcodesign } from './rcodesign.mjs';

/** Echtes Zertifikat vorhanden? Dann signiert electron-builder anschließend selbst (nur auf macOS). */
const hasMacCertificate = () => Boolean(process.env.CSC_LINK || process.env.CSC_NAME);

/**
 * Unter Windows startet electron-builder NSIS über makensis.cmd. Auf diesem Weg werden Anführungszeichen in Argumenten
 * verdoppelt, was makensis.exe nicht versteht: Texte und Pfade mit Leerzeichen brechen den Bau ab. Mit dieser Variable
 * ruft electron-builder dasselbe makensis.exe direkt auf.
 */
async function callMakensisDirectly(packager) {
  if (process.platform !== 'win32' || process.env.ELECTRON_BUILDER_NSIS_DIR) return;
  const { getMakeNsisPath } = await import('app-builder-lib/out/toolsets/windows.js');
  const { path } = await getMakeNsisPath(packager.config.toolsets?.nsis);
  const dir = join(dirname(path), 'windows');
  if (existsSync(join(dir, 'Bin', 'makensis.exe'))) process.env.ELECTRON_BUILDER_NSIS_DIR = dir;
}

/** @param {import('electron-builder').AfterPackContext} context */
export default async function afterPack(context) {
  const { appOutDir, packager, electronPlatformName: platform } = context;

  // Das Programm soll sich nicht als allgemeine Node.js-Laufzeit missbrauchen lassen und nur das geprüfte app.asar laden.
  await packager.addElectronFuses(context, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: false,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: platform !== 'linux',
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  });

  if (platform === 'win32') await callMakensisDirectly(packager);

  if (platform === 'linux') {
    const target = join(appOutDir, 'AppRun');
    copyFileSync(join(import.meta.dirname, 'AppRun'), target);
    chmodSync(target, 0o755);
    rmSync(join(appOutDir, 'chrome-sandbox'), { force: true }); // wirkt nur mit setuid root, das ein AppImage nicht haben kann
  }

  if (platform === 'darwin' && !(process.platform === 'darwin' && hasMacCertificate())) {
    // Ohne gültige (mindestens Ad-hoc-)Signatur startet auf Apple Silicon nichts.
    const app = join(appOutDir, `${packager.appInfo.productFilename}.app`);
    if (process.platform === 'darwin') execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
    else execFileSync(await rcodesign(), ['sign', app], { stdio: 'inherit' });
    console.log(`  • Ad-hoc-Signatur gesetzt: ${app}`);
  }
}
