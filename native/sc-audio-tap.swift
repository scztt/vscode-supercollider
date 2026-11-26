// sc-audio-tap: captures every output channel one process sends to its output
// device, with Core Audio process taps (macOS 14.2+).
//
//   sc-audio-tap --pid <pid> [--sample-rate <hz>] [--mute]
//   sc-audio-tap --pid <pid> --list
//
// stdout: interleaved 16-bit little-endian PCM, dithered, every channel of
//         every output stream of the process's output device, in order.
// stderr: one JSON object per line: {"type": "ready" | "device" | "warning" |
//         "error" | "ended", ...}. "ready" gives the format of stdout.
//
// --sample-rate resamples (default: the device's rate). --mute keeps the
// process's audio from reaching the device while it is tapped (for tests).
// --list reports the device and its streams without capturing.
//
// A tap records silence, without error, until the app that started this
// helper has the "System Audio Recording Only" permission.

import AVFoundation
import CoreAudio
import Foundation

struct Failure: Error { let message: String }

func emit(_ object: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: object) else { return }
    data.append(0x0A)
    data.withUnsafeBytes { _ = write(2, $0.baseAddress, $0.count) }
}

func check(_ status: OSStatus, _ what: String) throws {
    if status != noErr {
        throw Failure(message: "\(what) failed (OSStatus \(status)).")
    }
}

func address(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

func readValue<T: BitwiseCopyable>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T,
                  scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) throws -> T {
    var addr = address(selector, scope)
    var value = initial
    var size = UInt32(MemoryLayout<T>.size)
    try check(AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &value), "Reading an audio property")
    return value
}

func readIDs(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector,
             scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) throws -> [AudioObjectID] {
    var addr = address(selector, scope)
    var size: UInt32 = 0
    try check(AudioObjectGetPropertyDataSize(object, &addr, 0, nil, &size), "Reading an audio property")
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.stride)
    if ids.isEmpty { return [] }
    try check(AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &ids), "Reading an audio property")
    return ids
}

func readString(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) throws -> String {
    var addr = address(selector)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    try check(AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &value), "Reading an audio property")
    return (value?.takeRetainedValue() as String?) ?? ""
}

// ---- Which device and streams ------------------------------------------------

struct OutputDevice {
    let id: AudioObjectID
    let uid: String
    let name: String
    let sampleRate: Double
    let streams: [Int]   // channels per output stream
}

func processObject(for pid: pid_t) throws -> AudioObjectID {
    var addr = address(kAudioHardwarePropertyTranslatePIDToProcessObject)
    var qualifier = pid
    var object = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    try check(AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr,
                                         UInt32(MemoryLayout<pid_t>.size), &qualifier, &size, &object),
              "Finding the process")
    if object == kAudioObjectUnknown {
        throw Failure(message: "Process \(pid) is not playing audio (is the server booted?).")
    }
    return object
}

func outputDevice(of process: AudioObjectID) throws -> OutputDevice {
    var id = (try? readIDs(process, kAudioProcessPropertyDevices, scope: kAudioObjectPropertyScopeOutput))?.first
    if id == nil {
        id = try readValue(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0))
        emit(["type": "warning", "message": "Could not tell which device the process plays to; using the default output."])
    }
    let device = id!
    let streams = try readIDs(device, kAudioDevicePropertyStreams, scope: kAudioObjectPropertyScopeOutput).map { stream in
        Int(try readValue(stream, kAudioStreamPropertyVirtualFormat, AudioStreamBasicDescription()).mChannelsPerFrame)
    }
    if streams.isEmpty {
        throw Failure(message: "The process's audio device has no outputs.")
    }
    return OutputDevice(id: device,
                        uid: try readString(device, kAudioDevicePropertyDeviceUID),
                        name: try readString(device, kAudioObjectPropertyName),
                        sampleRate: try readValue(device, kAudioDevicePropertyNominalSampleRate, Float64(0)),
                        streams: streams)
}

// ---- Capture -------------------------------------------------------------------

final class Capture {
    let channels: Int
    let floatFormat: AVAudioFormat
    let converter: AVAudioConverter
    let ratio: Double
    let writer = DispatchQueue(label: "sc-audio-tap.writer")
    var pendingFrames = 0          // handed to the writer, not yet written (guarded by `lock`)
    let lock = NSLock()
    let maxPendingFrames: Int
    var warnedLayout = false
    var warnedBacklog = false

    var taps: [AudioObjectID] = []
    var aggregate = AudioObjectID(kAudioObjectUnknown)
    var procID: AudioDeviceIOProcID?

    init(channels: Int, inputRate: Double, outputRate: Double) throws {
        self.channels = channels
        self.ratio = outputRate / inputRate
        guard let layout = AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_DiscreteInOrder | UInt32(channels)) else {
            throw Failure(message: "Unsupported channel count \(channels).")
        }
        floatFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: inputRate, interleaved: false, channelLayout: layout)
        let int16Format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: outputRate, interleaved: true, channelLayout: layout)
        guard let converter = AVAudioConverter(from: floatFormat, to: int16Format) else {
            throw Failure(message: "Cannot convert \(inputRate) Hz to \(outputRate) Hz, \(channels) channels.")
        }
        converter.dither = true
        converter.sampleRateConverterQuality = AVAudioQuality.max.rawValue
        converter.sampleRateConverterAlgorithm = AVSampleRateConverterAlgorithm_Mastering
        self.converter = converter
        maxPendingFrames = Int(inputRate * 2)
    }

    func start(process: AudioObjectID, device: OutputDevice, mute: Bool) throws {
        var tapUIDs: [String] = []
        for index in device.streams.indices {
            let description = CATapDescription(processes: [process], deviceUID: device.uid, stream: UInt(index))
            description.name = "SuperCollider co-op stream \(index)"
            description.isPrivate = true
            description.muteBehavior = mute ? .muted : .unmuted
            var tap = AudioObjectID(kAudioObjectUnknown)
            try check(AudioHardwareCreateProcessTap(description, &tap), "Creating the audio tap")
            taps.append(tap)
            tapUIDs.append(description.uuid.uuidString)

            let format = try readValue(tap, kAudioTapPropertyFormat, AudioStreamBasicDescription())
            if debugCallbacks > 0 {
                emit(["type": "debug", "tapFormat": ["rate": format.mSampleRate, "channels": format.mChannelsPerFrame,
                                                     "flags": format.mFormatFlags, "bytesPerFrame": format.mBytesPerFrame]])
            }
            if format.mFormatID != kAudioFormatLinearPCM || format.mFormatFlags & kAudioFormatFlagIsFloat == 0 || format.mBitsPerChannel != 32 {
                throw Failure(message: "The tap delivers an unexpected sample format.")
            }
        }

        let description: [String: Any] = [
            kAudioAggregateDeviceNameKey: "SuperCollider co-op tap",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceMainSubDeviceKey: device.uid,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: device.uid]],
            kAudioAggregateDeviceTapListKey: tapUIDs.map { [kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: $0] },
        ]
        try check(AudioHardwareCreateAggregateDevice(description as CFDictionary, &aggregate), "Creating the capture device")

        let queue = DispatchQueue(label: "sc-audio-tap.io", qos: .userInteractive)
        try check(AudioDeviceCreateIOProcIDWithBlock(&procID, aggregate, queue) { [unowned self] _, input, _, _, _ in
            self.receive(input)
        }, "Starting capture")
        try check(AudioDeviceStart(aggregate, procID), "Starting capture")
        if debugCallbacks > 0 {
            emit(["type": "debug", "aggregateRate": (try? readValue(aggregate, kAudioDevicePropertyNominalSampleRate, Float64(0))) ?? -1])
        }
    }

    // Called synchronously from the device's IO: copy the samples out and hand
    // them to the writer. The aggregate's inputs end with the taps' streams
    // (any inputs of the device itself come first), so take the trailing
    // buffers that hold `channels` channels.
    func receive(_ input: UnsafePointer<AudioBufferList>) {
        let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
        if debugCallbacks > 0 {
            debugCallbacks -= 1
            emit(["type": "debug", "buffers": list.map { ["channels": $0.mNumberChannels, "bytes": $0.mDataByteSize] }])
        }
        var buffers: [AudioBuffer] = []
        var total = 0
        for buffer in list.reversed() where total < channels {
            buffers.insert(buffer, at: 0)
            total += Int(buffer.mNumberChannels)
        }
        guard total == channels, let first = buffers.first, first.mNumberChannels > 0 else {
            if !warnedLayout {
                warnedLayout = true
                emit(["type": "warning", "message": "Unexpected capture buffer layout (\(total) of \(channels) channels)."])
            }
            return
        }
        let frames = Int(first.mDataByteSize) / (4 * Int(first.mNumberChannels))
        if frames == 0 { return }

        lock.lock()
        let backlog = pendingFrames
        if backlog < maxPendingFrames { pendingFrames += frames }
        lock.unlock()
        if backlog >= maxPendingFrames {
            if !warnedBacklog {
                warnedBacklog = true
                emit(["type": "warning", "message": "The reader is not keeping up; dropping audio."])
            }
            return
        }

        guard let copy = AVAudioPCMBuffer(pcmFormat: floatFormat, frameCapacity: AVAudioFrameCount(frames)) else { return }
        copy.frameLength = AVAudioFrameCount(frames)
        let planes = copy.floatChannelData!
        var channel = 0
        for buffer in buffers {
            let width = Int(buffer.mNumberChannels)
            if let data = buffer.mData?.assumingMemoryBound(to: Float.self) {
                for c in 0..<width {
                    let plane = planes[channel + c]
                    for f in 0..<frames { plane[f] = data[f * width + c] }
                }
            } else {
                for c in 0..<width { planes[channel + c].update(repeating: 0, count: frames) }
            }
            channel += width
        }
        writer.async { self.convertAndWrite(copy) }
    }

    func convertAndWrite(_ input: AVAudioPCMBuffer) {
        defer {
            lock.lock()
            pendingFrames -= Int(input.frameLength)
            lock.unlock()
        }
        var fed = false
        let capacity = AVAudioFrameCount((Double(input.frameLength) * ratio).rounded(.up)) + 64
        while true {
            guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity) else { return }
            var error: NSError?
            let status = converter.convert(to: output, error: &error) { _, inputStatus in
                if fed {
                    inputStatus.pointee = .noDataNow
                    return nil
                }
                fed = true
                inputStatus.pointee = .haveData
                return input
            }
            if status == .error {
                emit(["type": "error", "message": "Conversion failed: \(error?.localizedDescription ?? "unknown")"])
                stopAndExit(1)
            }
            let bytes = output.audioBufferList.pointee.mBuffers
            if output.frameLength > 0, let data = bytes.mData {
                writeAll(data, Int(output.frameLength) * channels * 2)
            }
            if status != .haveData { return }
        }
    }

    func writeAll(_ pointer: UnsafeMutableRawPointer, _ count: Int) {
        var offset = 0
        while offset < count {
            let written = write(1, pointer + offset, count - offset)
            if written < 0 {
                if errno == EINTR { continue }
                stopAndExit(0)   // The reader went away.
            }
            offset += written
        }
    }

    func stop() {
        if aggregate != kAudioObjectUnknown {
            if let procID {
                AudioDeviceStop(aggregate, procID)
                AudioDeviceDestroyIOProcID(aggregate, procID)
            }
            AudioHardwareDestroyAggregateDevice(aggregate)
            aggregate = AudioObjectID(kAudioObjectUnknown)
        }
        taps.forEach { AudioHardwareDestroyProcessTap($0) }
        taps = []
    }
}

var capture: Capture?
var debugCallbacks = 0
var sources: [DispatchSourceProtocol] = []

func stopAndExit(_ code: Int32) -> Never {
    capture?.stop()
    exit(code)
}

// ---- Main ------------------------------------------------------------------------

func run() throws {
    var pid: pid_t?
    var outputRate: Double?
    var mute = false
    var list = false
    var args = CommandLine.arguments.dropFirst().makeIterator()
    while let arg = args.next() {
        switch arg {
        case "--pid": pid = args.next().flatMap { pid_t($0) }
        case "--sample-rate": outputRate = args.next().flatMap { Double($0) }
        case "--mute": mute = true
        case "--list": list = true
        case "--debug": debugCallbacks = 3
        default: throw Failure(message: "Unknown argument \(arg).")
        }
    }
    guard let pid else { throw Failure(message: "Usage: sc-audio-tap --pid <pid> [--sample-rate <hz>] [--mute] [--list]") }
    if #unavailable(macOS 14.2) {
        throw Failure(message: "Capturing a process's audio needs macOS 14.2 or later.")
    }

    let process = try processObject(for: pid)
    let device = try outputDevice(of: process)
    let channels = device.streams.reduce(0, +)
    let info: [String: Any] = ["device": device.name, "uid": device.uid, "deviceSampleRate": device.sampleRate,
                               "channels": channels, "streams": device.streams]
    if list {
        emit(info.merging(["type": "device"]) { a, _ in a })
        exit(0)
    }

    let rate = outputRate ?? device.sampleRate
    let newCapture = try Capture(channels: channels, inputRate: device.sampleRate, outputRate: rate)
    capture = newCapture

    signal(SIGPIPE, SIG_IGN)
    for sig in [SIGTERM, SIGINT, SIGHUP] {
        signal(sig, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        source.setEventHandler { stopAndExit(0) }
        source.resume()
        sources.append(source)
    }
    let watch = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
    watch.setEventHandler {
        emit(["type": "ended", "message": "The server stopped."])
        stopAndExit(0)
    }
    watch.resume()
    sources.append(watch)

    try newCapture.start(process: process, device: device, mute: mute)
    emit(info.merging(["type": "ready", "sampleRate": rate]) { a, _ in a })
}

do {
    try run()
} catch let failure as Failure {
    emit(["type": "error", "message": failure.message])
    stopAndExit(1)
} catch {
    emit(["type": "error", "message": "\(error)"])
    stopAndExit(1)
}
dispatchMain()
