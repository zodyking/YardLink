import SwiftUI

/// Puts a parked container back on its chassis, one question to a screen like
/// New Pickup: a bare chassis already at its location, or one typed in, then
/// a check before it is saved. History records it as a correction.
struct LinkChassisView: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss

    let containerId: String
    let containerNumber: String
    let locationId: String?
    let locationName: String?
    let onLinked: () -> Void

    private enum Step { case pick, type, review }

    @State private var step: Step = .pick
    @State private var onSite: [SiteChassis] = []
    @State private var loading = true
    @State private var chassisNumber = ""
    @State private var saving = false
    @State private var errorMessage: String?
    @State private var heldBy: String?
    @State private var key = RetryKey()

    private var box: String { Marking.formatContainer(containerNumber) }
    private var progress: Double {
        switch step {
        case .pick: return 1 / 3
        case .type: return 2 / 3
        case .review: return 1
        }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ProgressView(value: progress)
                    .tint(Brand.linkBlue)

                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if let errorMessage { ErrorBanner(message: errorMessage) }
                        content
                    }
                    .padding(16)
                    .animation(.easeInOut(duration: 0.2), value: step)
                }
                .scrollDismissesKeyboard(.interactively)
            }
            .screenBackground()
            .navigationTitle("Link Chassis")
            .navigationBarTitleDisplayMode(.inline)
            .lightBar()
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    if step == .pick {
                        Button("Close") { dismiss() }
                    } else {
                        Button { back() } label: { Label("Back", systemImage: "chevron.left") }
                    }
                }
            }
            .safeAreaInset(edge: .bottom) { bottomBar }
            .confirmPrompt(
                "Take it off \(heldBy ?? "the other container")?",
                message: "That chassis is under \(heldBy ?? "another container"). It comes off that one and goes under \(box).",
                isPresented: Binding(get: { heldBy != nil }, set: { if !$0 { heldBy = nil } }),
                cancelLabel: "Keep It There",
                actions: [.primary("Move the Chassis") { Task { await save(releaseHeld: true) } }]
            )
            .task { await loadOnSite() }
        }
    }

    @ViewBuilder
    private var content: some View {
        switch step {
        case .pick:
            StepPrompt(text: "Which chassis is \(box) on?")
            if loading {
                ProgressView().frame(maxWidth: .infinity, minHeight: 100)
            } else {
                if !onSite.isEmpty {
                    FieldLabel(text: "Bare chassis at \(locationName ?? "this location")")
                    ForEach(onSite) { unit in
                        OptionRow(
                            symbol: "box.truck.fill",
                            title: Marking.maskChassis(unit.number),
                            detail: unit.provider,
                            selected: chassisNumber == Marking.maskChassis(unit.number)
                        ) {
                            chassisNumber = Marking.maskChassis(unit.number)
                            step = .review
                        }
                    }
                }
                OptionRow(symbol: "plus", title: "Another chassis", detail: "Type its number; a new one is added") {
                    chassisNumber = ""
                    step = .type
                }
            }
        case .type:
            StepPrompt(text: "What is the chassis number?")
            MarkingField(
                placeholder: "AIMZ481345",
                text: Binding(get: { chassisNumber }, set: { chassisNumber = Marking.maskChassis($0) }),
                state: chassisNumber.isEmpty ? .idle : (Marking.isCompleteChassis(chassisNumber) ? .ok : .problem)
            )
            Text("Four letters then six digits, as painted on the chassis.")
                .font(.footnote)
                .foregroundColor(Brand.muted)
        case .review:
            StepPrompt(text: "Check it, then link.")
            Card {
                reviewRow("Container", box)
                reviewRow("Chassis", chassisNumber)
                if let locationName { reviewRow("At", locationName) }
            }
            Label("Saved to the history as a correction.", systemImage: "clock.arrow.circlepath")
                .font(.footnote)
                .foregroundColor(Brand.muted)
        }
    }

    private func reviewRow(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label).font(.subheadline).foregroundColor(Brand.muted)
            Spacer()
            Text(value).font(.subheadline.weight(.semibold).monospaced()).foregroundColor(Brand.navy)
        }
    }

    @ViewBuilder
    private var bottomBar: some View {
        switch step {
        case .type:
            BottomBar {
                Button("Continue") { step = .review }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(!Marking.isCompleteChassis(chassisNumber))
            }
        case .review:
            BottomBar {
                Button(saving ? "Saving…" : "Link Chassis") { Task { await save(releaseHeld: false) } }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(saving)
            }
        case .pick:
            EmptyView()
        }
    }

    private func back() {
        errorMessage = nil
        step = step == .review && !onSite.contains(where: { Marking.maskChassis($0.number) == chassisNumber }) ? .type : .pick
    }

    private func loadOnSite() async {
        defer { loading = false }
        guard let api = model.api, let locationId else { return }
        do {
            let detail: LocationDetail = try await api.get("/api/locations/\(locationId)")
            onSite = detail.chassis ?? []
        } catch {
            errorMessage = model.handle(error)
        }
    }

    private struct LinkBody: Encodable {
        let eventId: String
        let chassisNumber: String
        let releaseHeldChassis: Bool
    }

    private func save(releaseHeld: Bool) async {
        guard let api = model.api, !saving else { return }
        saving = true
        errorMessage = nil
        defer { saving = false }
        do {
            let _: OkResult = try await api.post("/api/containers/\(containerId)/chassis", body: LinkBody(
                eventId: key.next(),
                chassisNumber: chassisNumber,
                releaseHeldChassis: releaseHeld
            ))
            key.settle()
            onLinked()
            dismiss()
        } catch let apiError as APIError where apiError.status == 409 && apiError.details["currentContainerId"] != nil && !releaseHeld {
            key.settle(apiError)
            heldBy = Marking.formatContainer(apiError.details["currentContainerNumber"] ?? "")
        } catch {
            key.settle(error)
            errorMessage = model.handle(error)
        }
    }
}
