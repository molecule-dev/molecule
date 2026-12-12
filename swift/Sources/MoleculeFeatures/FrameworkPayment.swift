import Foundation
import MoleculeAuth
import MoleculeCore
import Observation

/// Lifecycle of a hosted checkout return. No charge is initiated here. The
/// authenticated API confirms an existing transaction and owns idempotency.
@MainActor @Observable public final class FrameworkPaymentVerification {
  public enum Status: String, Sendable { case idle, verifying, failed, verified }
  public struct Failure: LocalizedError {
    public let status: Int
    public let message: String
    public var errorDescription: String? { message }
  }
  public struct Options {
    public var provider: String?
    public var enabled: Bool
    public var cleanURL: Bool
    public var onVerified: @MainActor () -> Void = {}
    public var onError: @MainActor (Failure) -> Void = { _ in }
    public var replace: @MainActor (URL) -> Void
    public init(
      provider: String? = nil, enabled: Bool = true, cleanURL: Bool = true,
      replace: @escaping @MainActor (URL) -> Void
    ) {
      self.provider = provider
      self.enabled = enabled
      self.cleanURL = cleanURL
      self.replace = replace
    }
  }
  public private(set) var status: Status = .idle
  public private(set) var error: Failure?
  public private(set) var provider: String?
  public private(set) var transactionId: String?
  public var isReturn: Bool {
    options.enabled && transactionId != nil && provider?.isEmpty == false
  }
  public var onVerified: @MainActor () -> Void
  public var onError: @MainActor (Failure) -> Void
  private let api: URL
  private let auth: FrameworkAuthClient
  private let http: any HTTPTransport
  private let logger: AppLogger
  private let options: Options
  private var payment: PaymentReturn
  private var mounted = true
  @ObservationIgnored private var request: Task<Void, Never>?
  fileprivate init(
    _ url: URL, api: URL, options: Options, auth: FrameworkAuthClient, http: any HTTPTransport,
    logger: AppLogger
  ) {
    self.api = api
    self.auth = auth
    self.http = http
    self.options = options
    self.logger = logger.child("useVerifyPaymentReturn")
    onVerified = options.onVerified
    onError = options.onError
    payment = PaymentReturn(url: url, provider: options.provider, verify: options.enabled)
    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    func read(_ key: String) -> String? {
      query.first { $0.name == key && $0.value?.isEmpty == false }?.value
    }
    transactionId =
      ["sessionId", "session_id", "subscriptionId", "subscription_id", "token"].compactMap(read)
      .first
    provider = read("provider") ?? options.provider
  }
  fileprivate func start(retry: Bool = false) {
    guard mounted, isReturn, let user = auth.user, status == .idle || (retry && status == .failed)
    else { return }
    do {
      guard let post = try payment.begin(baseURL: api, userID: user.id, retry: retry) else {
        return
      }
      status = .verifying
      error = nil
      request = Task {
        let reply: HTTPResult
        do {
          guard auth.user?.id == user.id else { throw AuthError.notSignedIn }
          reply = try await http.send(post)
          guard (200...299).contains(reply.status) else {
            throw Failure(
              status: reply.status, message: "Request failed with status " + String(reply.status))
          }
        } catch {
          payment.finish(status: nil)
          let failure = error as? Failure ?? Failure(status: 0, message: error.localizedDescription)
          if mounted && auth.user?.id == user.id {
            fail(failure)
          } else {
            await warn(
              "Verifying the payment failed after the page unmounted", failure, provider: provider)
          }
          return
        }
        payment.finish(status: reply.status)
        guard auth.user?.id == user.id else { return }
        do { _ = try await auth.refresh() } catch {
          await warn("Refreshing the profile after payment failed", error)
        }
        guard mounted, auth.user?.id == nil || auth.user?.id == user.id else { return }
        status = .verified
        onVerified()
        if mounted && options.cleanURL {
          transactionId = nil
          provider = options.provider
          options.replace(payment.cleaned)
        }
      }
    } catch { fail(.init(status: 0, message: error.localizedDescription)) }
  }
  private func fail(_ failure: Failure) {
    status = .failed
    error = failure
    onError(failure)
  }
  private func warn(_ message: String, _ failure: Error, provider: String? = nil) async {
    var context = ["error": failure.localizedDescription]
    if let failure = failure as? Failure { context["status"] = String(failure.status) }
    context["provider"] = provider
    await logger.log(.warn, message, context: context)
  }
  public func retry() { start(retry: true) }
  public func settle() async { await request?.value }
  fileprivate func detach() { mounted = false }
}

extension FrameworkHooks {
  public func useVerifyPaymentReturn(
    _ url: URL, api: URL, options: FrameworkPaymentVerification.Options
  )
    async throws -> FrameworkPaymentVerification
  {
    let client = try await useAuthClient()
    let http = try await service(APIClient.bond, name: "session")
    let logger = try? await service(AppLogger.bond)
    let binding = FrameworkPaymentVerification(
      url, api: api, options: options, auth: client, http: http, logger: logger ?? AppLogger())
    let stop = client.subscribe { [weak binding] _ in binding?.start() }
    try await own {
      stop()
      binding.detach()
    }
    return binding
  }
}
