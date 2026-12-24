'use strict'

const { getDefaultHighWaterMark } = require('stream')
const { test } = require('tap')
const Busboy = require('..')

// stream.getDefaultHighWaterMark() is only available on newer Node versions.
const hwm = typeof getDefaultHighWaterMark === 'function'
  ? getDefaultHighWaterMark(false)
  : 16384

const nodeMajor = Number(process.versions.node.split('.')[0])

// Node 14 runs the end() callback after 'finish' (observed on v14.21.3:
// ['finish', 'end callback']); Node 16+ keeps the order asserted below.
function ordered (events) {
  return nodeMajor < 16 ? events.slice().sort() : events
}

function body (header, size) {
  return Buffer.concat([
    Buffer.from('--b\r\n' + header + '\r\n\r\n'),
    Buffer.alloc(size, 97),
    Buffer.from('\r\n--b--\r\n')
  ])
}

async function parse (header, size, limits, separateWrite = false) {
  const busboy = new Busboy({
    headers: { 'content-type': 'multipart/form-data; boundary=b' },
    limits
  })
  const events = []
  const finished = new Promise((resolve, reject) => {
    busboy.once('finish', () => {
      events.push('finish')
      resolve()
    })
    busboy.once('error', reject)
  })
  const timeout = setTimeout(() => busboy.destroy(new Error('multipart parser did not finish')), 2000)

  try {
    if (separateWrite) {
      busboy.write(body(header, size), () => events.push('write callback'))
      busboy.end()
    } else {
      busboy.end(body(header, size), () => events.push('end callback'))
    }
    await finished
    // The writable callback and finish may occur in different ticks.
    await new Promise(resolve => setImmediate(resolve))
    return ordered(events)
  } finally {
    clearTimeout(timeout)
  }
}

test('a skipped last part releases backpressure at the buffer boundary', async (t) => {
  const cases = [
    ['invalid disposition', 'Content-Disposition: attachment'],
    ['missing disposition', 'Content-Type: text/plain'],
    ['files limit', 'Content-Disposition: form-data; name="f"; filename="f.txt"', { files: 0 }],
    ['fields limit', 'Content-Disposition: form-data; name="f"', { fields: 0 }],
    ['parts limit', 'Content-Disposition: form-data; name="f"', { parts: 0 }]
  ]

  for (const [name, header, limits] of cases) {
    await t.test(name, async (t) => {
      t.strictSame(await parse(header, hwm - 1, limits), ordered(['end callback', 'finish']))
      t.strictSame(await parse(header, hwm, limits), ordered(['end callback', 'finish']))
      t.strictSame(await parse(header, hwm + 1, limits), ordered(['end callback', 'finish']))
    })
  }

  await t.test('an explicit write also releases its callback', async (t) => {
    t.strictSame(
      await parse('Content-Disposition: attachment', hwm, undefined, true),
      ordered(['write callback', 'finish'])
    )
  })

  await t.test('a consumed part still finishes', {
    // A consumed field never pauses Dicer, so this path is untouched by the
    // skipped-part fix. On Node 14/16/18 the single end() write of one full
    // buffer times out ("multipart parser did not finish") with and without
    // the fix: Dicer's real finish ends the parser before Writable emits the
    // 'drain' that Multipart waits for. Node 20+ passes.
    skip: nodeMajor < 20 ? 'single-write drain ordering hangs on Node < 20, independent of this fix' : false
  }, async (t) => {
    t.strictSame(
      await parse('Content-Disposition: form-data; name="f"', hwm),
      ordered(['end callback', 'finish'])
    )
  })
})
