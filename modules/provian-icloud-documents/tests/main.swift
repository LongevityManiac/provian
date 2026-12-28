import Foundation

enum TestError: Error { case upload }
var time: TimeInterval = 0
var reads = 0
try ICloudUploadConfirmation.waitForGroup(names: ["a"], idleLimit: 3, state: { _ in
  reads += 1
  return .init(uploaded: reads >= 3, uploading: reads < 3, error: nil)
}, now: { time }, pause: { time += 1 })
precondition(reads == 3, "must wait for cloud acknowledgement")

for state in [
  ICloudUploadConfirmation.State(uploaded: nil, uploading: nil, error: nil),
  .init(uploaded: false, uploading: false, error: nil),
  .init(uploaded: true, uploading: true, error: nil)
] {
  time = 0
  do {
    try ICloudUploadConfirmation.waitForGroup(names: ["a"], idleLimit: 2, state: { _ in state }, now: { time }, pause: { time += 1 })
    fatalError("local, unknown or still uploading must time out")
  } catch ICloudUploadConfirmation.Failure.timeout { precondition(time == 2) }
}
do {
  try ICloudUploadConfirmation.waitForGroup(names: ["a"], idleLimit: 2, state: { _ in .init(uploaded: true, uploading: false, error: TestError.upload) })
  fatalError("upload error must fail even with stale uploaded flag")
} catch TestError.upload {}
// First item deliberately lags the second, and a lock suspends the poller.
time = 0
reads = 0
try ICloudUploadConfirmation.waitForGroup(names: ["a","b"], idleLimit: 3, state: { name in
  if name == "b" { reads += 1 }
  return .init(uploaded: time >= (name == "b" ? 181 : 183), uploading: false, error: nil)
}, now: { time }, pause: { time += time == 0 ? 180 : 1 })
precondition(time == 183 && reads == 3)
time = 0
do {
  try ICloudUploadConfirmation.waitForGroup(names: ["a","b","c"], idleLimit: 3, totalLimit: 4, state: { name in
    .init(uploaded: time >= (name == "b" ? 2 : 6), uploading: false, error: nil)
  }, now: { time }, pause: { time += 1 })
  fatalError("partial progress must not waive total limit")
} catch ICloudUploadConfirmation.Failure.timeout { precondition(time == 4) }
print("iCloud confirmation: 7 cases passed")
