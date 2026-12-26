import * as task from './lib/gulp/task.ts';
import { copyCodiconsTask } from './lib/compilation.ts';
import { runEsbuildBundle } from './lib/esbuild.ts';
import { compileNonNativeExtensionsBuildTask, compileNativeExtensionsBuildTask, compileExtensionMediaBuildTask } from './gulpfile.extensions.ts';
import { packageRehTask } from './gulpfile.reh.ts';
import { packageClientTask } from './gulpfile.vscode.ts';

task.task(task.define('compile-all-extensions', task.series(
	compileNonNativeExtensionsBuildTask, compileExtensionMediaBuildTask, compileNativeExtensionsBuildTask
)));

// Bundling also writes to out-build, so these must not run at the same time.
for (const [name, target] of [['vscode', 'desktop'], ['vscode-reh', 'server']] as const) {
	task.task(task.define(`minify-${name}`, task.series(
		copyCodiconsTask,
		() => runEsbuildBundle(`out-${name}-min`, true, true, target)
	)));
}

// alpine stands for Linux with musl
for (const target of ['darwin-arm64', 'linux-x64', 'linux-arm64', 'alpine-x64', 'alpine-arm64']) {
	const [platform, arch] = target.split('-');
	task.task(task.define(`package-vscode-reh-${target}`, task.series(
		packageRehTask('reh', platform, arch, 'out-vscode-reh-min', `aether-reh-${target}`)
	)));
}

task.task(task.define('package-vscode-darwin-arm64', task.series(
	packageClientTask('darwin', 'arm64', 'out-vscode-min', 'Aether-darwin-arm64')
)));
