import Foundation
import Vision

let locale = Locale(identifier: "pt_BR")
let screenshot = URL(fileURLWithPath: CommandLine.arguments[1])
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["pt-BR", "en-US"]
try VNImageRequestHandler(url: screenshot).perform([request])

let recognized = (request.results ?? [])
    .compactMap { $0.topCandidates(1).first?.string }
    .joined(separator: " ")
    .folding(options: [.caseInsensitive, .diacriticInsensitive], locale: locale)
    .components(separatedBy: .whitespacesAndNewlines)
    .filter { !$0.isEmpty }
    .joined(separator: " ")

guard recognized.contains("entre no budboost"), recognized.contains("acesse seu plano e seus treinos") else {
    exit(1)
}
print("iOS Simulator rendered the Portuguese BudBoost sign-in screen.")
