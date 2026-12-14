import Foundation
import Capacitor
#if canImport(CoreNFC)
import CoreNFC
#endif

/**
 * Reads and writes BudBoost NFC stickers with the system's Core NFC sheet. Background scans
 * use the Universal Link. An in-app scan can read an old sticker without visiting its host.
 *
 * Only NDEF stickers: no card emulation, nothing reads or copies a gym's access card.
 *
 * Usage from JS:
 *   const NfcTags = registerPlugin('NfcTags')
 *   await NfcTags.isAvailable()     // { supported, enabled }
 *   await NfcTags.read({ alert: 'Hold the top…', done: 'Sticker read.' })  // { url }
 *   await NfcTags.write({ url, alert: 'Hold the top…', done: 'Sticker ready.' })
 *   await NfcTags.cancel()
 * Failures use cancelled | read-only | too-small | unsupported | failed.
 */
@objc(NfcTagsPlugin)
public class NfcTagsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NfcTagsPlugin"
    public let jsName = "NfcTags"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "write", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
    ]

    #if canImport(CoreNFC)
    private enum Operation {
        case read
        case write(NFCNDEFMessage)
    }

    private struct Request {
        let call: CAPPluginCall
        let operation: Operation
        let done: String
        let invalid: String
    }

    private var session: NFCNDEFReaderSession?
    private var pending: Request?
    #endif

    @objc func isAvailable(_ call: CAPPluginCall) {
        #if canImport(CoreNFC)
        let ok = NFCNDEFReaderSession.readingAvailable
        call.resolve(["supported": ok, "enabled": ok])
        #else
        call.resolve(["supported": false, "enabled": false])
        #endif
    }

    @objc func read(_ call: CAPPluginCall) {
        #if canImport(CoreNFC)
        start(call, operation: .read)
        #else
        call.reject("this iPhone cannot read NFC stickers", "unsupported")
        #endif
    }

    @objc func write(_ call: CAPPluginCall) {
        #if canImport(CoreNFC)
        guard let url = call.getString("url"), !url.isEmpty, url.count <= 512,
              let record = NFCNDEFPayload.wellKnownTypeURIPayload(string: url) else {
            call.reject("url is required", "failed")
            return
        }
        start(call, operation: .write(NFCNDEFMessage(records: [record])))
        #else
        call.reject("this iPhone cannot write NFC stickers", "unsupported")
        #endif
    }

    @objc func cancel(_ call: CAPPluginCall) {
        #if canImport(CoreNFC)
        DispatchQueue.main.async {
            if let session = self.session {
                self.finish(session, code: "cancelled", why: "cancelled")
                session.invalidate()
            }
            call.resolve()
        }
        #else
        call.resolve()
        #endif
    }

    #if canImport(CoreNFC)
    private func start(_ call: CAPPluginCall, operation: Operation) {
        guard NFCNDEFReaderSession.readingAvailable else {
            call.reject("NFC stickers are not supported on this iPhone", "unsupported")
            return
        }
        let alert = call.getString("alert") ?? ""
        let request = Request(call: call, operation: operation, done: call.getString("done") ?? "",
                              invalid: call.getString("invalid") ?? "Etiqueta NFC não reconhecida pelo BudBoost.")
        DispatchQueue.main.async {
            if let previous = self.session {
                self.finish(previous, code: "cancelled", why: "replaced by a newer NFC action")
                previous.invalidate()
            }
            let session = NFCNDEFReaderSession(delegate: self, queue: .main, invalidateAfterFirstRead: false)
            if !alert.isEmpty { session.alertMessage = alert }
            self.pending = request
            self.session = session
            session.begin()
        }
    }

    /// All state changes run on the main queue. A callback from an old session cannot end a new one.
    private func finish(_ session: NFCNDEFReaderSession, value: [String: Any] = [:], code: String? = nil, why: String = "") {
        guard self.session === session, let request = pending else { return }
        self.session = nil
        pending = nil
        if let code = code { request.call.reject(why, code) } else { request.call.resolve(value) }
    }

    private func fail(_ session: NFCNDEFReaderSession, _ code: String, _ why: String) {
        guard self.session === session else { return }
        finish(session, code: code, why: why)
        session.invalidate(errorMessage: why)
    }

    private func complete(_ session: NFCNDEFReaderSession, result: [String: Any]) {
        guard self.session === session, let request = pending else { return }
        if !request.done.isEmpty { session.alertMessage = request.done }
        finish(session, value: result)
        session.invalidate()
    }

    private static func stickerURL(_ url: URL) -> Bool {
        guard url.absoluteString.count <= 512, let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.user == nil, parts.password == nil else { return false }
        let host = parts.host?.lowercased()
        let scheme = parts.scheme?.lowercased()
        if scheme == "https", host == "budboost.com.br" {
            guard let fragment = parts.percentEncodedFragment else { return false }
            return parts.port == nil && parts.percentEncodedPath == "/nfc"
                && parts.percentEncodedQuery == nil && fragment.hasPrefix("/nfc?") && fragment.count > 5
        }
        let legacyWeb = (scheme == "https" && (parts.port == nil || parts.port == 443))
            || (scheme == "http" && (parts.port == nil || parts.port == 80))
        if legacyWeb, host == "opengym.ch" || host == "www.opengym.ch" {
            return ["/nfc", "/nfc/", "/nfc.html"].contains(parts.percentEncodedPath)
                && parts.percentEncodedQuery?.isEmpty == false
        }
        if scheme == "opengym", parts.port == nil, let host = host {
            if host == "exercise" {
                return parts.percentEncodedPath.range(of: "^/+[A-Za-z0-9_-]{1,64}/*$", options: .regularExpression) != nil
            }
            guard ["", "/"].contains(parts.percentEncodedPath) else { return false }
            return host == "start" || host == "checkin" || (host == "nfc" && parts.percentEncodedQuery?.isEmpty == false)
        }
        return false
    }

    private func readSticker(_ tag: NFCNDEFTag, session: NFCNDEFReaderSession, invalid: String) {
        tag.readNDEF { message, error in
            DispatchQueue.main.async {
                if let error = error { self.fail(session, "failed", error.localizedDescription); return }
                guard let url = message?.records.lazy.compactMap({ $0.wellKnownTypeURIPayload() }).first,
                      Self.stickerURL(url) else { self.fail(session, "failed", invalid); return }
                self.complete(session, result: ["url": url.absoluteString])
            }
        }
    }

    private func writeSticker(_ message: NFCNDEFMessage, to tag: NFCNDEFTag, session: NFCNDEFReaderSession) {
        tag.queryNDEFStatus { status, capacity, error in
            DispatchQueue.main.async {
                guard self.session === session else { return }
                if let error = error { self.fail(session, "failed", error.localizedDescription); return }
                switch status {
                case .notSupported: self.fail(session, "unsupported", "This sticker can't hold a link.")
                case .readOnly: self.fail(session, "read-only", "This sticker is locked.")
                case .readWrite:
                    if capacity < message.length { self.fail(session, "too-small", "This sticker is too small."); return }
                    tag.writeNDEF(message) { error in
                        DispatchQueue.main.async {
                            if let error = error { self.fail(session, "failed", error.localizedDescription); return }
                            self.complete(session, result: ["written": true])
                        }
                    }
                @unknown default: self.fail(session, "failed", "Unknown sticker.")
                }
            }
        }
    }
    #endif
}

#if canImport(CoreNFC)
extension NfcTagsPlugin: NFCNDEFReaderSessionDelegate {
    public func readerSessionDidBecomeActive(_ session: NFCNDEFReaderSession) {}

    public func readerSession(_ session: NFCNDEFReaderSession, didInvalidateWithError error: Error) {
        // Cancel on the sheet, its timeout, or our own invalidate after a write (settled by then).
        let code = (error as? NFCReaderError)?.code
        let cancelled = code == .readerSessionInvalidationErrorUserCanceled || code == .readerSessionInvalidationErrorSessionTimeout
        DispatchQueue.main.async {
            self.finish(session, code: cancelled ? "cancelled" : "failed", why: error.localizedDescription)
        }
    }

    // Required, never used: a session with tag detection gets didDetect tags instead.
    public func readerSession(_ session: NFCNDEFReaderSession, didDetectNDEFs messages: [NFCNDEFMessage]) {}

    public func readerSession(_ session: NFCNDEFReaderSession, didDetect tags: [NFCNDEFTag]) {
        guard self.session === session else { return }
        guard tags.count == 1, let tag = tags.first else {
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(500)) {
                if self.session === session { session.restartPolling() }
            }
            return
        }
        session.connect(to: tag) { error in
            DispatchQueue.main.async {
                guard self.session === session, let request = self.pending else { return }
                if let error = error { self.fail(session, "failed", error.localizedDescription); return }
                switch request.operation {
                case .read: self.readSticker(tag, session: session, invalid: request.invalid)
                case .write(let message): self.writeSticker(message, to: tag, session: session)
                }
            }
        }
    }
}
#endif
