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

func readArchive(resources: URL, extensionID: String, token: String, groupID: String? = nil) -> Message {
  let unavailable = ["status": "unavailable"]
  guard UUID(uuidString: token) != nil else { return unavailable }
  do {
    let config = (try? Data(contentsOf: resources.appendingPathComponent("config.json")))
      .flatMap { try? JSONDecoder().decode([String: String].self, from: $0) }
    let node = config?["node"] ?? resources.deletingLastPathComponent().appendingPathComponent("Helpers/node").path
    let root = ProcessInfo.processInfo.environment["YEXU_CHROME_ROOT"] ?? config?["root"] ??
      FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Google/Chrome").path

    let child = Process()
    child.executableURL = URL(fileURLWithPath: node)
    // Profile reads use Node for filesystem and LevelDB access. They do not require executable JIT memory.
    let arguments = ["--jitless", resources.appendingPathComponent("archive.cjs").path, root, extensionID, token]
    child.arguments = arguments + (groupID.map { [$0] } ?? [])
    let output = Pipe()
    child.standardInput = FileHandle.nullDevice
    child.standardOutput = output
    child.standardError = FileHandle.nullDevice
    try child.run()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    child.waitUntilExit()

    // Keep the reply within Chrome's 1 MiB native-host message limit.
    guard child.terminationStatus == 0, (groupID == "search-index" || data.count < 950_000),
      let archive = try JSONSerialization.jsonObject(with: data) as? Message
    else { return unavailable }
    return archive
  } catch {
    return unavailable
  }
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
  exit(1)
}
