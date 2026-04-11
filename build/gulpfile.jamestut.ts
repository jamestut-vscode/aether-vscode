import gulp from 'gulp';
import * as task from './lib/gulp/task.ts';
import { compileNonNativeExtensionsBuildTask, compileNativeExtensionsBuildTask, compileExtensionMediaBuildTask } from './gulpfile.extensions.ts';
import { packageRehTask } from './gulpfile.reh.ts';
import { packageClientTask } from './gulpfile.vscode.ts';

gulp.task(task.define('compile-all-extensions', task.series(
	compileNonNativeExtensionsBuildTask, compileExtensionMediaBuildTask, compileNativeExtensionsBuildTask
)));

// alpine stands for Linux with musl
for (const target of ['darwin-arm64', 'linux-x64', 'linux-arm64', 'alpine-x64', 'alpine-arm64']) {
	const [platform, arch] = target.split('-');
	gulp.task(task.define(`package-vscode-reh-${target}`, task.series(
		packageRehTask('reh', platform, arch, 'out-vscode-reh-min', `aether-reh-${target}`)
	)));
}

gulp.task(task.define('package-vscode-darwin-arm64', task.series(
	packageClientTask("darwin", "arm64", "out-vscode-min", "Aether-darwin-arm64")
)));
