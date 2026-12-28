import SwiftUI

@main
struct Twin: App {
    @State private var journal = Journal()
    init() { Probe.shared.mark("loaded") }
    var body: some Scene { WindowGroup { AllEntries().onAppear { Probe.shared.mark("first changed"); Probe.shared.stayAwake(); Finger.play() }.environment(journal).tint(.accent) } }
}

@MainActor @Observable
final class Journal {
    var entries: [Entry] = []
    var ready = false
    let database = Database()

    func find(_ words: String) async {
        let found = await database.find(words)
        guard !Task.isCancelled else { return }
        entries = found
        if !ready { Probe.shared.shows("rows") }
        ready = true
    }
}

extension Color {
    static func by(light: (Double, Double, Double), dark: (Double, Double, Double)) -> Color {
        Color(uiColor: UIColor { traits in
            let (r, g, b) = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: r / 255, green: g / 255, blue: b / 255, alpha: 1)
        })
    }
    static let page = by(light: (250, 245, 238), dark: (24, 20, 18))
    static let ink = by(light: (52, 42, 36), dark: (240, 232, 222))
    static let accent = by(light: (170, 72, 38), dark: (240, 150, 110))
}

struct AllEntries: View {
    @Environment(Journal.self) private var journal
    @State private var search = ""
    @State private var path: [Entry] = []
    @State private var writing: Entry?
    @State private var settings = false

    var body: some View {
        NavigationStack(path: $path) {
            List(journal.entries) { entry in
                NavigationLink(value: entry) { Row(entry: entry) }
                    .listRowBackground(Color.page)
                    .frame(height: 76)
                    .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20))
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Color.page)
            .overlay {
                if journal.ready && journal.entries.isEmpty {
                    if search.isEmpty { ContentUnavailableView("Nothing here yet", systemImage: "book") } else { ContentUnavailableView.search(text: search) }
                }
            }
            .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search")
            .navigationTitle("Journal")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: Entry.self) { entry in Reading(entry: entry) }
            .toolbar {
                Button("Settings", systemImage: "gearshape") { settings = true }
                Button("New entry", systemImage: "square.and.pencil") { writing = Entry() }
            }
            .task(id: search) { await journal.find(search) }
        }
        .sheet(item: $writing) { entry in Writing(entry: entry) }
        .sheet(isPresented: $settings) { Text("Settings").presentationDetents([.medium]) }
    }
}

struct Row: View {
    let entry: Entry
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(entry.text).font(.body).foregroundStyle(Color.ink).lineLimit(1)
            Text(entry.written, format: .dateTime.weekday(.wide).day().month(.wide).year()).font(.footnote).foregroundStyle(Color.ink.opacity(0.68)).lineLimit(1)
        }
    }
}

struct Reading: View {
    @Environment(Journal.self) private var journal
    @Environment(\.dismiss) private var dismiss
    let entry: Entry
    @State private var sure = false
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text(entry.written, format: .dateTime.weekday(.wide).day().month(.wide).year()).font(.title2.bold())
                Text(entry.text)
                if !entry.place.isEmpty { Label(entry.place, systemImage: "mappin.and.ellipse").font(.footnote) }
                Button("Delete", role: .destructive) { sure = true }.frame(maxWidth: .infinity)
            }
            .foregroundStyle(Color.ink)
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Color.page)
        .toolbar { ShareLink(item: entry.text) }
        .confirmationDialog("Delete this entry?", isPresented: $sure) {
            Button("Delete", role: .destructive) {
                Task { await journal.database.delete(entry.id); await journal.find(""); dismiss() }
            }
        }
    }
}

struct Writing: View {
    @Environment(Journal.self) private var journal
    @Environment(\.dismiss) private var dismiss
    @State var entry: Entry
    var body: some View {
        NavigationStack {
            TextEditor(text: $entry.text).scrollContentBackground(.hidden).padding().background(Color.page)
                .navigationTitle("Entry").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    Button("Done") {
                        Task { if !entry.text.isEmpty { await journal.database.put(entry); await journal.find("") }; dismiss() }
                    }
                }
        }
    }
}
