import assert from 'node:assert/strict'

export const localDockerPrefix = ['docker', '--host', process.platform === 'win32'
  ? 'npipe:////./pipe/docker_engine'
  : 'unix:///var/run/docker.sock']

export function localDockerArgs(argv) {
  assert.deepEqual(argv.slice(0, localDockerPrefix.length), localDockerPrefix)
  return argv.slice(localDockerPrefix.length)
}

export function localDockerInspectName(file, args) {
  const name = args.at(-1)
  assert.deepEqual([file, ...args], [...localDockerPrefix, 'inspect', name])
  return name
}
