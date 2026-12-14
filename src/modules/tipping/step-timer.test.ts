import {expect, test} from 'bun:test'
import {createStepTimer} from './step-timer.js'

test('each step is the time since the previous one and the total spans them all', () => {
  const clock = [0, 120, 150, 1000, 1000]
  const timer = createStepTimer(() => clock.shift() ?? 0)

  timer.step('first_ms')
  timer.step('second_ms')
  timer.step('third_ms')

  expect(timer.snapshot()).toEqual({first_ms: 120, second_ms: 30, third_ms: 850, total_ms: 1000})
})
