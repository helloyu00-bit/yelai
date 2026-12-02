import Darwin
import Foundation

// Chrome native messaging uses length-prefixed JSON over the host's standard streams.
typealias Message = [String: Any]

func readExactly(_ count: Int) -> Data? {
  var bytes = Data()
  while bytes.count < count {
    guard let part = try? FileHandle.standardInput.read(upToCount: count - bytes.count),
      !part.isEmpty
    else { return nil }
    bytes.append(part)
  }
  return bytes
}

func readMessage() -> Message? {
  guard let prefix = readExactly(4) else { return nil }
  let count = prefix.withUnsafeBytes { Int(UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self))) }
  guard count > 0, count < 8 * 1024 * 1024, let data = readExactly(count) else { return nil }
  return (try? JSONSerialization.jsonObject(with: data)) as? Message
}

func writeMessage(_ message: Message) throws {
  let data = try JSONSerialization.data(withJSONObject: message)
  var size = UInt32(data.count).littleEndian
  var packet = Data(bytes: &size, count: 4)
  packet.append(data)
  try FileHandle.standardOutput.write(contentsOf: packet)
}

final class ArchiveDaemon {
  private var process: Process?
  private var stdinPipe: Pipe?
  private var stdoutPipe: Pipe?
  private var buffer = Data()
  private var nextReqID = 0
  private var launchKey: String?

  func stop() {
    try? stdinPipe?.fileHandleForWriting.close()
    try? stdoutPipe?.fileHandleForReading.close()
    if let proc = process, proc.isRunning {
      proc.terminate()
    }
    process?.waitUntilExit()
    process = nil
    stdinPipe = nil
    stdoutPipe = nil
    buffer.removeAll(keepingCapacity: false)
    launchKey = nil
  }

  private func startIfNeeded(node: String, script: String, root: String, extensionID: String) throws {
    let key = "\(node)\0\(script)\0\(root)\0\(extensionID)"
    if let proc = process, proc.isRunning, launchKey == key {
      return
    }
    stop()
    let child = Process()
    child.executableURL = URL(fileURLWithPath: node)
    // Profile reads use Node for filesystem and LevelDB access. They do not require executable JIT memory.
    child.arguments = ["--jitless", script, "--daemon", root, extensionID]
    let input = Pipe()
    let output = Pipe()
    child.standardInput = input
    child.standardOutput = output
    child.standardError = FileHandle.nullDevice
    do {
      try child.run()
    } catch {
      try? input.fileHandleForWriting.close()
      try? input.fileHandleForReading.close()
      try? output.fileHandleForWriting.close()
      try? output.fileHandleForReading.close()
      throw error
    }
    process = child
    stdinPipe = input
    stdoutPipe = output
    buffer.removeAll(keepingCapacity: false)
    launchKey = key
  }

  private func readLine(from handle: FileHandle) -> Data? {
    let newline = UInt8(ascii: "\n")
    let fd = handle.fileDescriptor
    var chunk = [UInt8](repeating: 0, count: 65536)
    while true {
      if let idx = buffer.firstIndex(of: newline) {
        let line = Data(buffer[buffer.startIndex..<idx])
        let nextStart = buffer.index(after: idx)
        buffer = Data(buffer[nextStart...])
        return line
      }
      if buffer.count > 64 * 1024 * 1024 { return nil }
      let n = chunk.withUnsafeMutableBytes { ptr -> Int in
        guard let base = ptr.baseAddress else { return -1 }
        return Darwin.read(fd, base, ptr.count)
      }
      if n < 0 {
        if errno == EINTR { continue }
        return nil
      }
      if n == 0 { return nil }
      buffer.append(contentsOf: chunk[0..<n])
    }
  }

  func request(
    node: String, script: String, root: String, extensionID: String, token: String, groupID: String?
  ) -> Message? {
    for attempt in 0..<2 {
      do {
        try startIfNeeded(node: node, script: script, root: root, extensionID: extensionID)
        guard let stdinHandle = stdinPipe?.fileHandleForWriting,
          let stdoutHandle = stdoutPipe?.fileHandleForReading
        else { throw CocoaError(.fileWriteUnknown) }

        nextReqID += 1
        let reqID = nextReqID
        var reqObj: Message = ["reqId": reqID, "token": token, "request": NSNull()]
        if let groupID = groupID {
          reqObj["request"] = groupID
        }
        var reqData = try JSONSerialization.data(withJSONObject: reqObj)
        reqData.append(UInt8(ascii: "\n"))
        try stdinHandle.write(contentsOf: reqData)

        guard let line = readLine(from: stdoutHandle),
          let envelope = (try? JSONSerialization.jsonObject(with: line)) as? Message,
          (envelope["reqId"] as? NSNumber)?.intValue == reqID,
          let payload = envelope["payload"] as? Message
        else {
          throw CocoaError(.fileReadCorruptFile)
        }
        return payload
      } catch {
        stop()
        if attempt == 1 { return nil }
      }
    }
    return nil
  }
}

let archiveDaemon = ArchiveDaemon()

func readArchive(resources: URL, extensionID: String, token: String, groupID: String? = nil) -> Message {
  let unavailable: Message = ["status": "unavailable"]
  guard UUID(uuidString: token) != nil else { return unavailable }
  let config = (try? Data(contentsOf: resources.appendingPathComponent("config.json")))
    .flatMap { try? JSONDecoder().decode([String: String].self, from: $0) }
  let node = config?["node"] ?? resources.deletingLastPathComponent().appendingPathComponent("Helpers/node").path
  let root = ProcessInfo.processInfo.environment["YEXU_CHROME_ROOT"] ?? config?["root"] ??
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Google/Chrome").path
  let script = resources.appendingPathComponent("archive.cjs").path

  guard let archive = archiveDaemon.request(
    node: node, script: script, root: root, extensionID: extensionID, token: token, groupID: groupID
  ) else { return unavailable }

  // Keep the reply within Chrome's 1 MiB native-host message limit.
  if groupID != "search-index" {
    guard let data = try? JSONSerialization.data(withJSONObject: archive),
      data.count < 950_000
    else { return unavailable }
  }
  return archive
}

// The signed installer uses an atomic, same-volume exchange when updating a loaded folder.
if CommandLine.arguments.count == 4 && CommandLine.arguments[1] == "--exchange" {
  guard renamex_np(CommandLine.arguments[2], CommandLine.arguments[3], UInt32(RENAME_SWAP)) == 0 else { perror("更新页序"); exit(1) }
  exit(0)
}

guard let origin = CommandLine.arguments.dropFirst().first, let url = URL(string: origin),
  url.scheme == "chrome-extension", let extensionID = url.host,
  extensionID.range(of: "^[a-p]{32}$", options: .regularExpression) != nil
else { exit(1) }

let resources = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
  .deletingLastPathComponent().appendingPathComponent("Resources")
signal(SIGPIPE, SIG_IGN)
do {
  defer { archiveDaemon.stop() }
  try writeMessage(["op": "ready", "memberLookup": true, "searchIndex": true])
  while let request = readMessage() {
    guard let token = request["token"] as? String else { continue }
    switch request["op"] as? String {
    case "archive":
      var result = readArchive(resources: resources, extensionID: extensionID, token: token)
      result["op"] = "archive"
      try writeMessage(result)
    case "search-index":
      guard let requestID = request["requestId"] as? String, UUID(uuidString: requestID) != nil else { continue }
      let result = readArchive(resources: resources, extensionID: extensionID, token: token, groupID: "search-index")
      var chunk: [Message] = [], size = 0
      for row in result["members"] as? [Message] ?? [] {
        let bytes = try JSONSerialization.data(withJSONObject: row).count + 1
        if bytes > 900_000 { continue }
        if size + bytes > 900_000 {
          try writeMessage(["op": "search-index", "requestId": requestID, "members": chunk])
          chunk.removeAll(keepingCapacity: true)
          size = 0
        }
        chunk.append(row)
        size += bytes
      }
      try writeMessage(["op": "search-index", "requestId": requestID, "members": chunk, "status": result["status"] ?? "unavailable"])
    case "group-members":
      guard let groupID = request["groupId"] as? String, UUID(uuidString: groupID) != nil,
        let requestID = request["requestId"] as? String, UUID(uuidString: requestID) != nil
      else { continue }
      var result = readArchive(resources: resources, extensionID: extensionID, token: token, groupID: groupID)
      result["op"] = "group-members"
      result["requestId"] = requestID
      try writeMessage(result)
    default:
      continue
    }
  }
} catch {
  archiveDaemon.stop()
  exit(1)
}
