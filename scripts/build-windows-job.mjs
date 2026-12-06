import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(file, args, options = {}) {
  const result = spawnSync(file, args, { windowsHide: true, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${path.basename(file)} failed (${result.status ?? result.signal})`);
  }
  return result;
}

function main() {
  let output = path.join(root, "apps", "desktop", "dist", "native");
  let test = false;
  let outputSeen = false;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--test" && !test) test = true;
    else if (
      args[i] === "--output" &&
      !outputSeen &&
      args[i + 1] &&
      !args[i + 1].startsWith("--")
    ) {
      output = path.resolve(args[++i]);
      outputSeen = true;
    } else throw new Error("Usage: node scripts/build-windows-job.mjs [--output <dir>] [--test]");
  }
  if (process.platform !== "win32") {
    console.log(
      `Windows Job native helper: NOT_RUN / SKIPPED on ${process.platform}; WinAPI tests require Windows.`,
    );
    return;
  }
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const vswhere = path.join(programFilesX86, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!fs.existsSync(vswhere)) throw new Error(`MSVC discovery requires vswhere.exe: ${vswhere}`);
  const installation = run(
    vswhere,
    [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath",
    ],
    { encoding: "utf8" },
  ).stdout.trim();
  if (!installation)
    throw new Error("No Visual Studio installation with MSVC x64 tools was found.");
  const vcvars = path.join(installation, "VC", "Auxiliary", "Build", "vcvars64.bat");
  if (!fs.existsSync(vcvars)) throw new Error(`MSVC environment script is missing: ${vcvars}`);
  const cmd =
    process.env.ComSpec ||
    path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  const setupEnv = { ...process.env, EPOWORK_JOB_VCVARS: vcvars };
  const compilerOverrides = new Set(["cl", "_cl_", "link", "_link_"]);
  // MSVC consumes these after argv parsing and can override /MT or enable
  // EPO_JOB_TEST. Exclude them before vcvars and from its resulting environment.
  for (const key of Object.keys(setupEnv))
    if (compilerOverrides.has(key.toLowerCase())) delete setupEnv[key];
  const setup = run(cmd, ["/d", "/u", "/s", "/c", '"call "%EPOWORK_JOB_VCVARS%" >nul && set"'], {
    env: setupEnv,
    windowsVerbatimArguments: true,
    encoding: "utf16le",
  });
  const env = {};
  for (const line of setup.stdout.split(/\r?\n/)) {
    const equals = line.indexOf("=");
    const key = line.slice(0, equals);
    if (equals > 0 && !compilerOverrides.has(key.toLowerCase())) env[key] = line.slice(equals + 1);
  }
  if (!env.VCToolsInstallDir) throw new Error("vcvars64 did not provide VCToolsInstallDir.");
  const compiler = path.join(env.VCToolsInstallDir, "bin", "Hostx64", "x64", "cl.exe");
  console.log(
    `Windows Job native toolchain: ${JSON.stringify({
      compiler,
      msvcToolsVersion: env.VCToolsVersion,
      windowsSdkVersion: env.WindowsSDKVersion,
      windowsSdkDirectory: env.WindowsSdkDir,
      compilerOverridesFiltered: [...compilerOverrides],
    })}`,
  );
  fs.mkdirSync(output, { recursive: true });
  // Keep linker/compiler intermediates out of the directory shipped as native/.
  const tempRoot = path.join(root, "test-results", "windows-job-build");
  fs.mkdirSync(tempRoot, { recursive: true });
  const temporary = fs.mkdtempSync(path.join(tempRoot, `${os.arch()}-`));
  try {
    const compile = (name, source, defines = []) => {
      const destination = path.join(output, `${name}.exe`);
      const staged = path.join(temporary, `${name}.exe`);
      run(
        compiler,
        [
          "/nologo",
          ...(name === "epowork-job" ? ["/Bv"] : []),
          "/std:c++17",
          "/permissive-",
          "/O2",
          "/MT",
          "/W4",
          "/WX",
          "/EHsc",
          "/DUNICODE",
          "/D_UNICODE",
          "/D_WIN32_WINNT=0x0A00",
          ...defines,
          path.join(root, "packages", "local-executor", "native", source),
          `/Fo${path.join(temporary, `${name}.obj`)}`,
          `/Fe${staged}`,
          "/link",
          "/INCREMENTAL:NO",
          "/SUBSYSTEM:CONSOLE",
          "/DYNAMICBASE",
          "/NXCOMPAT",
        ],
        { env, cwd: temporary, stdio: "inherit" },
      );
      if (!fs.existsSync(staged)) throw new Error(`MSVC did not create ${staged}`);
      fs.copyFileSync(staged, destination);
      console.log(`Windows Job native helper: built ${destination}`);
    };
    compile("epowork-job", "windows-job.cpp");
    if (test) {
      compile("epowork-job-test", "windows-job.cpp", ["/DEPO_JOB_TEST"]);
      compile("epowork-job-probe", "windows-job-probe.cpp");
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(
    `Windows Job native build FAILED: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
