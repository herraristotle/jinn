export class ApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly currentVersion?: number
  /** Operator-actionable guidance from the server, when the failure is one the
   *  operator can fix locally (e.g. a missing OS privilege). Shown verbatim. */
  readonly remedy?: string

  constructor(status: number, message: string, code?: string, currentVersion?: number, remedy?: string) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.code = code
    this.currentVersion = currentVersion
    this.remedy = remedy
  }
}

/** Structured conditional-edit failure for the Todos surface. */
export class TodoApiError extends ApiError {
  constructor(status: number, message: string, code?: string, currentVersion?: number) {
    super(status, message, code, currentVersion)
    this.name = "TodoApiError"
  }
}
