// Runs after the app has been assembled and before it is signed and packaged.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { rcodesign } from './rcodesign.mjs';

/** Is there a real certificate? Then electron-builder signs afterwards itself (only on macOS). */
const hasMacCertificate = () => Boolean(process.env.CSC_LINK || process.env.CSC_NAME);

/**
 * On Windows electron-builder starts NSIS through makensis.cmd. That doubles the quotation marks in arguments, which
 * makensis.exe does not understand: texts and paths with spaces abort the build. With this variable electron-builder
 * calls the same makensis.exe directly.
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

  // The program must not be usable as a general Node.js runtime and must load only the verified app.asar.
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
    rmSync(join(appOutDir, 'chrome-sandbox'), { force: true }); // only works with setuid root, which an AppImage cannot have
  }

  if (platform === 'darwin' && !(process.platform === 'darwin' && hasMacCertificate())) {
    // Without a valid (at least ad-hoc) signature nothing starts on Apple Silicon.
    const app = join(appOutDir, `${packager.appInfo.productFilename}.app`);
    if (process.platform === 'darwin') execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
    else execFileSync(await rcodesign(), ['sign', app], { stdio: 'inherit' });
    console.log(`  • Ad-hoc signature set: ${app}`);
  }
}
