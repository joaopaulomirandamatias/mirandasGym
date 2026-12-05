import Foundation
import Vision

let locale = Locale(identifier: "pt_BR")
let screenshot = URL(fileURLWithPath: CommandLine.arguments[1])
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["pt-BR", "en-US"]
do {
    try VNImageRequestHandler(url: screenshot).perform([request])
} catch {
    FileHandle.standardError.write(Data("Vision could not read the simulator screenshot.\n".utf8))
    exit(2)
}

let recognized = (request.results ?? [])
    .compactMap { $0.topCandidates(1).first?.string }
    .joined(separator: " ")
    .folding(options: [.caseInsensitive, .diacriticInsensitive], locale: locale)
    .components(separatedBy: .whitespacesAndNewlines)
    .filter { !$0.isEmpty }
    .joined(separator: " ")

// The account-required native entry uses the brand and buttons from Login's mobile branch.
let brandVisible = recognized.contains("budboost") || recognized.contains("bud boost")
guard brandVisible, recognized.contains("entrar"), recognized.contains("criar conta") else {
    exit(1)
}
print("iOS Simulator rendered the Portuguese BudBoost sign-in screen.")
