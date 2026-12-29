/**
 * A real child process standing in for Claude Code. It logs how it was called, waits for the
 * "go" file when one is expected, and prints what reply.json holds at that moment.
 */
export const FAKE = `#!${process.execPath}
const fs = require('fs'), dir = __dirname
if (process.argv[2] === 'auth') { console.log(fs.readFileSync(dir + '/auth.json', 'utf8')); process.exit() }
let input = ''
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  fs.appendFileSync(dir + '/calls', JSON.stringify({ args: process.argv.slice(2), input: JSON.parse(input), files: fs.readdirSync('.'), pid: process.pid }) + '\\n')
  const t = setInterval(() => {
    if (fs.existsSync(dir + '/hold')) return
    clearInterval(t)
    if (process.argv.includes('stream-json')) console.log('{"type":"system"}')
    process.stdout.write(fs.readFileSync(dir + '/reply.json', 'utf8'))
    // What to answer from the second time on, if that differs.
    if (fs.existsSync(dir + '/next.json')) fs.renameSync(dir + '/next.json', dir + '/reply.json')
  }, 5)
})`
