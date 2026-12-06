#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <aclapi.h>
#include <process.h>
#include <io.h>

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <cwchar>
#include <exception>
#include <limits>
#include <new>
#include <string>
#include <utility>
#include <vector>

namespace {
constexpr DWORD kFailure = 125;
constexpr DWORD kCancelled = 130;
constexpr DWORD kTimedOut = 124;
constexpr ULONGLONG kDrainTimeoutMs = 10000;
constexpr ULONGLONG kObservationTimeoutMs = 1000;
constexpr DWORD kObservationIntervalMs = 5;
constexpr DWORD kEmptyObservations = 3;
constexpr DWORD kLimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

struct Failure {
  const char* operation;
  DWORD error;
};
[[noreturn]] void Fail(const char* operation, DWORD error = GetLastError()) {
  throw Failure{operation, error ? error : ERROR_GEN_FAILURE};
}

class Handle {
 public:
  Handle() = default;
  explicit Handle(HANDLE value) : value_(value) {}
  ~Handle() { Reset(); }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  HANDLE Get() const { return value_; }
  explicit operator bool() const { return value_ && value_ != INVALID_HANDLE_VALUE; }
  void Reset(HANDLE value = nullptr) {
    if (*this) CloseHandle(value_);
    value_ = value;
  }
 private:
  HANDLE value_ = nullptr;
};

std::string Number(DWORD value) { return std::to_string(static_cast<unsigned long>(value)); }
std::string PidsJson(const std::vector<DWORD>& pids) {
  std::string result = "[";
  for (DWORD pid : pids) {
    if (result.size() != 1) result += ',';
    result += Number(pid);
  }
  return result + ']';
}

class Status {
 public:
  explicit Status(std::string token) : token_(std::move(token)) {}
  bool Emit(const std::string& json) const {
    const intptr_t raw = _get_osfhandle(3);
    if (raw == -1) return false;
    const HANDLE output = reinterpret_cast<HANDLE>(raw);
    const std::string line = "\x1e" "EPOJOB:" + token_ + ':' + json + '\n';
    size_t offset = 0;
    while (offset < line.size()) {
      DWORD written = 0;
      const DWORD length = static_cast<DWORD>((std::min)(
          line.size() - offset, static_cast<size_t>(MAXDWORD)));
      if (!WriteFile(output, line.data() + offset, length, &written, nullptr) || written == 0)
        return false;
      offset += written;
    }
    return true;
  }
  void Error(const char* operation, DWORD error) const {
    // operation is always an ASCII constant, never untrusted argv or output.
    Emit(std::string("{\"protocolVersion\":1,\"event\":\"error\",\"operation\":\"") + operation +
         "\",\"win32Error\":" + Number(error) + '}');
  }
 private:
  std::string token_;
};

bool IsToken(const wchar_t* value) {
  if (wcslen(value) != 32) return false;
  for (size_t i = 0; i < 32; ++i) {
    const wchar_t c = value[i];
    if (!((c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f') ||
          (c >= L'A' && c <= L'F'))) return false;
  }
  return true;
}
std::string FindToken(int argc, wchar_t** argv) {
  std::string result(32, '0');
  unsigned matches = 0;
  for (int i = 1; i + 1 < argc && wcscmp(argv[i], L"--") != 0; ++i) {
    if (wcscmp(argv[i], L"--token") == 0 && IsToken(argv[i + 1])) {
      ++matches;
      for (size_t j = 0; j < 32; ++j) result[j] = static_cast<char>(argv[i + 1][j]);
    }
  }
  return matches == 1 ? result : std::string(32, '0');
}
DWORD ParsePid(const wchar_t* text) {
  if (!*text) Fail("Arguments", ERROR_INVALID_PARAMETER);
  uint64_t value = 0;
  for (const wchar_t* p = text; *p; ++p) {
    if (*p < L'0' || *p > L'9') Fail("Arguments", ERROR_INVALID_PARAMETER);
    value = value * 10 + static_cast<unsigned>(*p - L'0');
    if (value > MAXDWORD) Fail("Arguments", ERROR_INVALID_PARAMETER);
  }
  if (!value) Fail("Arguments", ERROR_INVALID_PARAMETER);
  return static_cast<DWORD>(value);
}
bool IsAbsolute(const std::wstring& file) {
  return (file.size() >= 3 &&
          ((file[0] >= L'A' && file[0] <= L'Z') || (file[0] >= L'a' && file[0] <= L'z')) &&
          file[1] == L':' && (file[2] == L'\\' || file[2] == L'/')) ||
         (file.size() > 2 && file[0] == L'\\' && file[1] == L'\\');
}
std::wstring QuoteArg(const std::wstring& value) {
  // CRT / CommandLineToArgvW quoting, including empty args and trailing '\\'.
  std::wstring quoted = L"\"";
  size_t slashes = 0;
  for (wchar_t c : value) {
    if (c == L'\\') {
      ++slashes;
    } else {
      quoted.append(slashes * (c == L'"' ? 2 : 1), L'\\');
      slashes = 0;
      if (c == L'"') quoted += L'\\';
      quoted += c;
    }
  }
  quoted.append(slashes * 2, L'\\');
  return quoted + L'"';
}
struct Options {
  DWORD owner = 0;
  DWORD ancestor = 0;
  bool verbatim = false;
#ifdef EPO_JOB_TEST
  bool failPostCreateAssignment = false;
  bool failInitialJobListAssignment = false;
  bool failJobQuery = false;
  bool failJobTerminate = false;
  bool omitJobList = false;
  bool crashBeforeResume = false;
#endif
  std::wstring file;
  std::wstring commandLine;
};
Options ParseOptions(int argc, wchar_t** argv) {
  Options options;
  unsigned seen = 0;
  int i = 1;
  for (; i < argc && wcscmp(argv[i], L"--") != 0; ++i) {
#ifdef EPO_JOB_TEST
    if (wcscmp(argv[i], L"--fail-post-create-assignment") == 0) {
      if (options.failPostCreateAssignment) Fail("Arguments", ERROR_INVALID_PARAMETER);
      options.failPostCreateAssignment = true;
      continue;
    }
    if (wcscmp(argv[i], L"--fail-initial-job-list-assignment") == 0) {
      if (options.failInitialJobListAssignment) Fail("Arguments", ERROR_INVALID_PARAMETER);
      options.failInitialJobListAssignment = true;
      continue;
    }
    if (wcscmp(argv[i], L"--fail-job-query") == 0) {
      if (options.failJobQuery) Fail("Arguments", ERROR_INVALID_PARAMETER);
      options.failJobQuery = true;
      continue;
    }
    if (wcscmp(argv[i], L"--fail-job-terminate") == 0) {
      if (options.failJobTerminate) Fail("Arguments", ERROR_INVALID_PARAMETER);
      options.failJobTerminate = true;
      continue;
    }
    if (wcscmp(argv[i], L"--omit-job-list") == 0) {
      if (options.omitJobList) Fail("Arguments", ERROR_INVALID_PARAMETER);
      options.omitJobList = true;
      continue;
    }
    if (wcscmp(argv[i], L"--crash-before-resume") == 0) {
      if (options.crashBeforeResume) Fail("Arguments", ERROR_INVALID_PARAMETER);
      options.crashBeforeResume = true;
      continue;
    }
#endif
    const std::wstring flag = argv[i];
    unsigned bit = 0;
    if (flag == L"--owner") bit = 1;
    else if (flag == L"--ancestor") bit = 2;
    else if (flag == L"--token") bit = 4;
    else if (flag == L"--verbatim") bit = 8;
    else if (flag == L"--protocol") bit = 16;
    else Fail("Arguments", ERROR_INVALID_PARAMETER);
    if ((seen & bit) || ++i >= argc) Fail("Arguments", ERROR_INVALID_PARAMETER);
    seen |= bit;
    if (bit == 1) options.owner = ParsePid(argv[i]);
    else if (bit == 2) options.ancestor = ParsePid(argv[i]);
    else if (bit == 4) {
      if (!IsToken(argv[i])) Fail("Arguments", ERROR_INVALID_PARAMETER);
    } else if (bit == 16) {
      if (wcscmp(argv[i], L"1") != 0) Fail("ProtocolVersion", ERROR_REVISION_MISMATCH);
    } else {
      if (wcscmp(argv[i], L"0") != 0 && wcscmp(argv[i], L"1") != 0)
        Fail("Arguments", ERROR_INVALID_PARAMETER);
      options.verbatim = wcscmp(argv[i], L"1") == 0;
    }
  }
  if (seen != 31 || i >= argc || ++i >= argc) Fail("Arguments", ERROR_INVALID_PARAMETER);
#ifdef EPO_JOB_TEST
  if (static_cast<unsigned>(options.failInitialJobListAssignment) +
          static_cast<unsigned>(options.failPostCreateAssignment) +
          static_cast<unsigned>(options.failJobQuery) +
          static_cast<unsigned>(options.failJobTerminate) +
          static_cast<unsigned>(options.omitJobList) +
          static_cast<unsigned>(options.crashBeforeResume) > 1)
    Fail("Arguments", ERROR_INVALID_PARAMETER);
#endif
  options.file = argv[i++];
  if (!IsAbsolute(options.file) || options.file.find(L'"') != std::wstring::npos)
    Fail("Arguments", ERROR_INVALID_PARAMETER);
  options.commandLine = QuoteArg(options.file);
  for (; i < argc; ++i) {
    options.commandLine += L' ';
    options.commandLine += options.verbatim ? argv[i] : QuoteArg(argv[i]);
  }
  if (options.commandLine.size() >= 32767) Fail("Arguments", ERROR_BAD_LENGTH);
  return options;
}

// NtQueryInformationProcess(ProcessBasicInformation) obtains kernel-recorded
// parent identities from the real, held process handles. No PID enumeration is
// used for containment or cleanup. Fail closed if this query is unavailable.
struct BasicProcessInformation {
  ULONG_PTR reserved1;
  PVOID peb;
  ULONG_PTR reserved2[2];
  ULONG_PTR pid;
  ULONG_PTR parentPid;
};
DWORD ParentPid(HANDLE process) {
  using Query = LONG(NTAPI*)(HANDLE, ULONG, PVOID, ULONG, PULONG);
  const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  if (!ntdll) Fail("GetModuleHandleW(ntdll)");
  const FARPROC address = GetProcAddress(ntdll, "NtQueryInformationProcess");
  if (!address) Fail("GetProcAddress(NtQueryInformationProcess)");
  Query query = nullptr;
  static_assert(sizeof(query) == sizeof(address), "function pointer size");
  std::memcpy(&query, &address, sizeof(query));
  BasicProcessInformation info{};
  const LONG status = query(process, 0, &info, sizeof(info), nullptr);
  if (status < 0) Fail("NtQueryInformationProcess", ERROR_GEN_FAILURE);
  if (!info.parentPid || info.parentPid > MAXDWORD)
    Fail("ValidateParentIdentity", ERROR_INVALID_PARAMETER);
  return static_cast<DWORD>(info.parentPid);
}
ULONGLONG CreationTime(HANDLE process) {
  FILETIME created{}, exited{}, kernel{}, user{};
  if (!GetProcessTimes(process, &created, &exited, &kernel, &user)) Fail("GetProcessTimes");
  ULARGE_INTEGER value{};
  value.LowPart = created.dwLowDateTime;
  value.HighPart = created.dwHighDateTime;
  return value.QuadPart;
}
bool InJob(HANDLE process, HANDLE job = nullptr) {
  BOOL result = FALSE;
  if (!IsProcessInJob(process, job, &result)) Fail("IsProcessInJob");
  return result != FALSE;
}
void RequireAlive(HANDLE process, const char* operation) {
  const DWORD result = WaitForSingleObject(process, 0);
  if (result == WAIT_FAILED) Fail("WaitForSingleObject");
  if (result != WAIT_TIMEOUT) Fail(operation, ERROR_PROCESS_ABORTED);
}

class Attributes {
 public:
  ~Attributes() {
    if (initialized_) DeleteProcThreadAttributeList(list_);
    if (list_) HeapFree(GetProcessHeap(), 0, list_);
  }
  void Initialize() {
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || !size)
      Fail("InitializeProcThreadAttributeList");
    list_ = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, size));
    if (!list_) Fail("HeapAlloc", ERROR_NOT_ENOUGH_MEMORY);
    if (!InitializeProcThreadAttributeList(list_, 2, 0, &size))
      Fail("InitializeProcThreadAttributeList");
    initialized_ = true;
  }
  void Set(DWORD_PTR attribute, void* value, SIZE_T size) {
    if (!UpdateProcThreadAttribute(list_, 0, attribute, value, size, nullptr, nullptr))
      Fail("UpdateProcThreadAttribute");
  }
  LPPROC_THREAD_ATTRIBUTE_LIST Get() const { return list_; }
 private:
  LPPROC_THREAD_ATTRIBUTE_LIST list_ = nullptr;
  bool initialized_ = false;
};

HANDLE Duplicate(HANDLE source, bool inherit, DWORD access = 0, DWORD options = DUPLICATE_SAME_ACCESS) {
  HANDLE result = nullptr;
  if (!source || source == INVALID_HANDLE_VALUE)
    Fail("DuplicateHandle", ERROR_INVALID_HANDLE);
  if (!DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(), &result,
                       access, inherit ? TRUE : FALSE, options)) Fail("DuplicateHandle");
  return result;
}

enum class Reason { None, Exited, Cancel, Timeout, Cleanup, OwnerExit, AncestorExit, Disconnect };
const char* ReasonName(Reason reason) {
  switch (reason) {
    case Reason::Exited: return "exited";
    case Reason::Cancel: return "cancel";
    case Reason::Timeout: return "timeout";
    case Reason::Cleanup: return "cleanup";
    case Reason::OwnerExit: return "owner-exit";
    case Reason::AncestorExit: return "ancestor-exit";
    default: return "disconnect";
  }
}
struct ControlBatch {
  Reason reason = Reason::None;
  DWORD error = 0;
  unsigned inspections = 0;
  bool go = false;
};
class ControlReader {
 public:
  ~ControlReader() { Stop(); }
  void Start() {
    state_ = new State;
    state_->input = Duplicate(GetStdHandle(STD_INPUT_HANDLE), false);
    state_->event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!state_->event) Fail("CreateEventW");
    const uintptr_t thread = _beginthreadex(nullptr, 0, Read, state_, 0, nullptr);
    if (!thread) Fail("_beginthreadex", ERROR_NOT_ENOUGH_MEMORY);
    thread_.Reset(reinterpret_cast<HANDLE>(thread));
  }
  HANDLE Event() const { return state_->event; }
  ControlBatch Take() {
    AcquireSRWLockExclusive(&state_->lock);
    const ControlBatch batch = state_->batch;
    state_->batch = {};
    ResetEvent(state_->event);
    ReleaseSRWLockExclusive(&state_->lock);
    return batch;
  }
  bool Stop() {
    if (!state_) return true;
    bool joined = true;
    InterlockedExchange(&state_->stopping, 1);
    if (thread_) {
      joined = false;
      for (unsigned i = 0; i < 50; ++i) {
        CancelSynchronousIo(thread_.Get());
        if (WaitForSingleObject(thread_.Get(), 10) == WAIT_OBJECT_0) {
          joined = true;
          break;
        }
      }
    }
    if (joined) {
      if (state_->input) CloseHandle(state_->input);
      if (state_->event) CloseHandle(state_->event);
      delete state_;
    }
    // On an exceptional uninterruptible read, retain its state until process
    // exit instead of freeing memory still used by the reader thread.
    state_ = nullptr;
    thread_.Reset();
    return joined;
  }
 private:
  struct State {
    HANDLE input = nullptr;
    HANDLE event = nullptr;
    SRWLOCK lock = SRWLOCK_INIT;
    volatile LONG stopping = 0;
    bool goReceived = false;
    ControlBatch batch;
  };
  static bool Post(State* state, Reason reason, DWORD error, bool inspect, bool go = false) {
    AcquireSRWLockExclusive(&state->lock);
    if (reason != Reason::None && state->batch.reason == Reason::None)
      state->batch.reason = reason;
    if (error) state->batch.error = error;
    if (go) {
      if (state->goReceived) state->batch.error = ERROR_INVALID_DATA;
      else {
        state->goReceived = true;
        state->batch.go = true;
      }
    }
    if (inspect) {
      if (state->batch.inspections < 1024) ++state->batch.inspections;
      else state->batch.error = ERROR_NOT_ENOUGH_QUOTA;
    }
    const bool keepReading = state->batch.reason == Reason::None && !state->batch.error;
    SetEvent(state->event);
    ReleaseSRWLockExclusive(&state->lock);
    return keepReading;
  }
  static unsigned __stdcall Read(void* argument) {
    State* state = static_cast<State*>(argument);
    char line[128]{};
    size_t length = 0;
    while (!InterlockedCompareExchange(&state->stopping, 0, 0)) {
      char buffer[256];
      DWORD count = 0;
      const BOOL ok = ReadFile(state->input, buffer, sizeof(buffer), &count, nullptr);
      const DWORD error = ok ? ERROR_SUCCESS : GetLastError();
      if (InterlockedCompareExchange(&state->stopping, 0, 0)) return 0;
      if (!ok || !count) {
        const bool disconnected = ok || error == ERROR_BROKEN_PIPE || error == ERROR_HANDLE_EOF ||
                                  error == ERROR_NO_DATA;
        Post(state, disconnected ? Reason::Disconnect : Reason::None,
             disconnected ? 0 : error, false);
        return 0;
      }
      for (DWORD i = 0; i < count; ++i) {
        const unsigned char c = static_cast<unsigned char>(buffer[i]);
        if (c == '\n') {
          if (length && line[length - 1] == '\r') --length;
          line[length] = 0;
          if (!length) continue;
          Reason reason = Reason::None;
          bool inspect = false;
          bool go = false;
          if (std::strcmp(line, "cancel") == 0) reason = Reason::Cancel;
          else if (std::strcmp(line, "timeout") == 0) reason = Reason::Timeout;
          else if (std::strcmp(line, "cleanup") == 0) reason = Reason::Cleanup;
          else if (std::strcmp(line, "inspect") == 0) inspect = true;
          else if (std::strcmp(line, "go") == 0) go = true;
          else {
            Post(state, Reason::None, ERROR_INVALID_DATA, false);
            return 0;
          }
          length = 0;
          if (!Post(state, reason, 0, inspect, go)) return 0;
        } else {
          if (length == sizeof(line) - 1 || (c < 0x20 && c != '\r') || c > 0x7e) {
            Post(state, Reason::None, ERROR_INVALID_DATA, false);
            return 0;
          }
          line[length++] = static_cast<char>(c);
        }
      }
    }
    return 0;
  }
  State* state_ = nullptr;
  Handle thread_;
};

struct Observation {
  DWORD active = 0;
  DWORD total = 0;
  DWORD limitTerminated = 0;
  std::vector<DWORD> pids;
};
bool SameAccounting(const JOBOBJECT_BASIC_ACCOUNTING_INFORMATION& a,
                    const JOBOBJECT_BASIC_ACCOUNTING_INFORMATION& b) {
  return a.ActiveProcesses == b.ActiveProcesses && a.TotalProcesses == b.TotalProcesses &&
         a.TotalTerminatedProcesses == b.TotalTerminatedProcesses;
}
JOBOBJECT_BASIC_ACCOUNTING_INFORMATION Accounting(HANDLE job) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
  if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                                 &accounting, sizeof(accounting), nullptr))
    Fail("QueryInformationJobObject(accounting)");
  // TotalTerminatedProcesses counts LIMIT violations, not all process exits.
  // Do not infer ActiveProcesses by subtracting it from TotalProcesses.
  if (accounting.ActiveProcesses > accounting.TotalProcesses ||
      accounting.TotalTerminatedProcesses > accounting.TotalProcesses)
    Fail("QueryInformationJobObject(invalid-accounting)", ERROR_INVALID_DATA);
  return accounting;
}
Observation Observe(HANDLE job, ULONGLONG outerDeadline = (std::numeric_limits<ULONGLONG>::max)()) {
  const ULONGLONG deadline = (std::min)(outerDeadline, GetTickCount64() + kObservationTimeoutMs);
  size_t capacity = 16;
  Observation previous;
  bool previousValid = false;
  do {
    const auto before = Accounting(job);
    capacity = (std::max)(capacity, static_cast<size_t>(before.ActiveProcesses));
    if (capacity > 1024 * 1024)
      Fail("QueryInformationJobObject(pids)", ERROR_NOT_ENOUGH_MEMORY);
    const size_t bytes = offsetof(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) +
                         capacity * sizeof(ULONG_PTR);
    if (bytes > MAXDWORD) Fail("QueryInformationJobObject(pids)", ERROR_NOT_ENOUGH_MEMORY);
    std::vector<ULONG_PTR> storage((bytes + sizeof(ULONG_PTR) - 1) / sizeof(ULONG_PTR));
    auto* list = reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(storage.data());
    if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, list,
                                   static_cast<DWORD>(bytes), nullptr)) {
      const DWORD error = GetLastError();
      if (error != ERROR_MORE_DATA) Fail("QueryInformationJobObject(pids)", error);
      capacity = (std::max)(capacity * 2, static_cast<size_t>(list->NumberOfAssignedProcesses));
      previousValid = false;
      continue;
    }
    if (list->NumberOfProcessIdsInList > capacity ||
        list->NumberOfProcessIdsInList > list->NumberOfAssignedProcesses)
      Fail("QueryInformationJobObject(invalid-pids)", ERROR_INVALID_DATA);
    Observation observation;
    for (DWORD i = 0; i < list->NumberOfProcessIdsInList; ++i) {
      if (!list->ProcessIdList[i] || list->ProcessIdList[i] > MAXDWORD)
        Fail("QueryInformationJobObject(invalid-pids)", ERROR_INVALID_DATA);
      observation.pids.push_back(static_cast<DWORD>(list->ProcessIdList[i]));
    }
    std::sort(observation.pids.begin(), observation.pids.end());
    if (std::adjacent_find(observation.pids.begin(), observation.pids.end()) != observation.pids.end())
      Fail("QueryInformationJobObject(duplicate-pids)", ERROR_INVALID_DATA);
    const auto after = Accounting(job);
    observation.active = after.ActiveProcesses;
    observation.total = after.TotalProcesses;
    observation.limitTerminated = after.TotalTerminatedProcesses;
    const bool consistent = SameAccounting(before, after) &&
        list->NumberOfAssignedProcesses == after.ActiveProcesses &&
        observation.pids.size() == after.ActiveProcesses;
    // The WinAPI queries are not atomic together. Require two consecutive
    // bracketed snapshots with unchanged accounting AND exact PID membership.
    if (consistent && previousValid && observation.active == previous.active &&
        observation.total == previous.total && observation.limitTerminated == previous.limitTerminated &&
        observation.pids == previous.pids) return observation;
    previousValid = consistent;
    previous = std::move(observation);
    Sleep(kObservationIntervalMs);
  } while (GetTickCount64() < deadline);
  Fail("ObserveJobAccountingStable", ERROR_TIMEOUT);
}

class Session {
 public:
  Session(const Options& options, const Status& status) : options_(options), status_(status) {}
  DWORD Run() {
    owner_.Reset(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, options_.owner));
    if (!owner_) Fail("OpenProcess(owner)");
    ancestor_.Reset(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, options_.ancestor));
    if (!ancestor_) Fail("OpenProcess(ancestor)");
    if (ParentPid(GetCurrentProcess()) != options_.owner || ParentPid(owner_.Get()) != options_.ancestor ||
        !(CreationTime(ancestor_.Get()) < CreationTime(owner_.Get()) &&
          CreationTime(owner_.Get()) < CreationTime(GetCurrentProcess())))
      Fail("ValidateParentIdentity", ERROR_INVALID_PARAMETER);
    RequireAlive(owner_.Get(), "ValidateOwner");
    RequireAlive(ancestor_.Get(), "ValidateAncestor");
    const bool ownerInJob = InJob(owner_.Get());
    const bool ancestorInJob = InJob(ancestor_.Get());

    job_.Reset(CreateJobObjectW(nullptr, nullptr));
    if (!job_) Fail("CreateJobObjectW");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = kLimitFlags;
    // Intentionally do not permit BREAKAWAY_OK or SILENT_BREAKAWAY_OK.
    if (!SetInformationJobObject(job_.Get(), JobObjectExtendedLimitInformation,
                                 &limits, sizeof(limits))) Fail("SetInformationJobObject");
#ifdef EPO_JOB_TEST
    if (options_.failJobQuery)
      restrictedQuery_.Reset(Duplicate(job_.Get(), false, JOB_OBJECT_TERMINATE, 0));
    if (options_.failJobTerminate)
      restrictedTerminate_.Reset(Duplicate(job_.Get(), false, JOB_OBJECT_QUERY, 0));
#endif

    SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
    Handle nullInput(CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                 &inheritable, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
    if (!nullInput) Fail("CreateFileW(NUL)");
    Handle output(Duplicate(GetStdHandle(STD_OUTPUT_HANDLE), true));
    Handle error(Duplicate(GetStdHandle(STD_ERROR_HANDLE), true));
    HANDLE handles[] = {nullInput.Get(), output.Get(), error.Get()};
    HANDLE jobs[] = {job_.Get()};
#ifdef EPO_JOB_TEST
    Handle restrictedInitialJob;
    if (options_.failInitialJobListAssignment) {
      // Feed a real Job handle without JOB_OBJECT_ASSIGN_PROCESS into the
      // initial JOB_LIST. UpdateProcThreadAttribute stores it; CreateProcessW
      // must reject the atomic assignment before exposing a target process.
      restrictedInitialJob.Reset(Duplicate(job_.Get(), false, JOB_OBJECT_QUERY, 0));
      jobs[0] = restrictedInitialJob.Get();
    }
#endif
    Attributes attributes;
    attributes.Initialize();
    attributes.Set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof(handles));
#ifdef EPO_JOB_TEST
    if (!options_.omitJobList)
#endif
      attributes.Set(PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs));
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    startup.StartupInfo.wShowWindow = SW_HIDE;
    startup.StartupInfo.hStdInput = nullInput.Get();
    startup.StartupInfo.hStdOutput = output.Get();
    startup.StartupInfo.hStdError = error.Get();
    startup.lpAttributeList = attributes.Get();
    control_.Start();
    RequireAlive(owner_.Get(), "ValidateOwner");
    RequireAlive(ancestor_.Get(), "ValidateAncestor");
    std::wstring commandLine = options_.commandLine;
    PROCESS_INFORMATION process{};
    // JOB_LIST performs AssignProcessToJobObject semantics inside process
    // creation, before any thread can run. A separate post-Create assignment
    // would leave an orphanable suspended process if this helper crashed.
    // No CREATE_BREAKAWAY_FROM_JOB: an external job stays in the nested chain.
    const BOOL created = CreateProcessW(
        options_.file.c_str(), commandLine.data(), nullptr, nullptr, TRUE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
        nullptr, nullptr, &startup.StartupInfo, &process);
    const DWORD createError = created ? ERROR_SUCCESS : GetLastError();
#ifdef EPO_JOB_TEST
    if (options_.failInitialJobListAssignment && !created) {
      const Observation observation = Observe(job_.Get());
      const bool noTarget = process.dwProcessId == 0 && process.dwThreadId == 0 &&
                            !process.hProcess && !process.hThread;
      restrictedInitialJob.Reset();
      job_.Reset();
      if (!status_.Emit(
              "{\"protocolVersion\":1,\"event\":\"test-initial-create-failed\",\"created\":false,"
              "\"pid\":" + Number(process.dwProcessId) +
              ",\"threadId\":" + Number(process.dwThreadId) +
              ",\"processHandle\":" + (process.hProcess ? "true" : "false") +
              ",\"threadHandle\":" + (process.hThread ? "true" : "false") +
              ",\"activeProcesses\":" + Number(observation.active) +
              ",\"pids\":" + PidsJson(observation.pids) + ",\"jobClosed\":true}"))
        Fail("WriteFile(status)");
      if (!noTarget || observation.active != 0 || !observation.pids.empty())
        Fail("CreateProcessW(initial-job-list-unexpected-target)", ERROR_INVALID_DATA);
      Fail("CreateProcessW(initial-job-list-assignment)", createError);
    }
#endif
    if (!created) Fail("CreateProcessW", createError);
    root_.Reset(process.hProcess);
    thread_.Reset(process.hThread);
    rootPid_ = process.dwProcessId;
#ifdef EPO_JOB_TEST
    if (options_.failInitialJobListAssignment)
      Fail("CreateProcessW(initial-job-list-unexpected-success)", ERROR_INVALID_DATA);
    if (options_.omitJobList &&
        !status_.Emit("{\"protocolVersion\":1,\"event\":\"test-created\"," +
                      IdentityFields(rootPid_) + '}'))
      Fail("WriteFile(status)");
#endif
    // An explicit same-job membership check confirms the atomic assignment;
    // do not attempt a second assignment (which has nested-job constraints).
    if (!InJob(root_.Get(), job_.Get())) Fail("IsProcessInJob", ERROR_INVALID_DATA);
#ifdef EPO_JOB_TEST
    if (options_.failPostCreateAssignment) {
      Handle queryOnly(Duplicate(job_.Get(), false, JOB_OBJECT_QUERY, 0));
      // This is deliberately a SECOND assignment after atomic JOB_LIST creation.
      // Keep it distinct from the initial CreateProcessW assignment failure.
      if (AssignProcessToJobObject(queryOnly.Get(), root_.Get()))
        Fail("AssignProcessToJobObject(post-create-unexpected-success)", ERROR_INVALID_DATA);
      Fail("AssignProcessToJobObject(post-create)", GetLastError());
    }
#endif
    if (!status_.Emit(std::string("{\"protocolVersion\":1,\"event\":\"ready\",") +
                      IdentityFields(rootPid_) + ",\"jobAssigned\":true,\"ownerInJob\":" +
                      (ownerInJob ? "true" : "false") + ",\"ancestorInJob\":" +
                      (ancestorInJob ? "true" : "false") + ",\"limitFlags\":" +
                      Number(kLimitFlags) + '}'))
      Fail("WriteFile(status)");
#ifdef EPO_JOB_TEST
    if (options_.crashBeforeResume) {
      TerminateProcess(GetCurrentProcess(), kFailure);
      Fail("TerminateProcess(test-crash)");
    }
#endif

    // Stay suspended until the owner validates ready and explicitly permits execution.
    // Cancellation/owner death/disconnect can finish the Job without any target code running.
    Reason reason = Wait(true);
    if (reason == Reason::None) {
      const DWORD suspended = ResumeThread(thread_.Get());
      if (suspended == MAXDWORD) Fail("ResumeThread");
      if (suspended != 1) Fail("ResumeThread", ERROR_INVALID_STATE);
      thread_.Reset();
      reason = Wait();
    }
    DWORD exitCode = reason == Reason::Timeout ? kTimedOut : kCancelled;
    if (reason == Reason::Exited && !GetExitCodeProcess(root_.Get(), &exitCode))
      Fail("GetExitCodeProcess");
    // The root exiting does not release ownership of detached descendants.
    // Terminate the entire job even on a successful root exit, then observe it.
    if (!Drain(exitCode)) return kFailure;
    // Job accounting is independent of the process object we already own.
    // Confirm this exact root HANDLE is signalled; never reopen it by PID.
    const DWORD rootWait = WaitForSingleObject(root_.Get(), 0);
    if (rootWait != WAIT_OBJECT_0)
      Fail("VerifyTrackedRootExited", rootWait == WAIT_FAILED ? GetLastError() : ERROR_PROCESS_ABORTED);
    if (!control_.Stop()) Fail("ControlReaderShutdown", ERROR_TIMEOUT);
    if (!status_.Emit(std::string("{\"protocolVersion\":1,\"event\":\"complete\",") +
                      IdentityFields(rootPid_) + ",\"reason\":\"" + ReasonName(reason) +
                      "\",\"exitCode\":" + Number(exitCode) +
                      ",\"activeProcesses\":0,\"pids\":[],\"emptyObservations\":" + Number(kEmptyObservations) + '}'))
      Fail("WriteFile(status)");
    return exitCode;
  }
  DWORD Error(const char* operation, DWORD error) {
    status_.Error(operation, error);
    TerminateUnresumedRoot();
    Drain(kFailure);
    if (!control_.Stop()) status_.Error("ControlReaderShutdown", ERROR_TIMEOUT);
    return kFailure;
  }
 private:
  std::string IdentityFields(DWORD pid) const {
    return "\"helperPid\":" + Number(GetCurrentProcessId()) +
           ",\"ownerPid\":" + Number(options_.owner) +
           ",\"ancestorPid\":" + Number(options_.ancestor) +
           ",\"pid\":" + Number(pid);
  }
  bool TerminateUnresumedRoot() {
    if (!root_ || !thread_) return true;
    const DWORD initial = WaitForSingleObject(root_.Get(), 0);
    if (initial == WAIT_FAILED) {
      status_.Error("WaitForSingleObject(root)", GetLastError());
      return false;
    }
    if (initial == WAIT_TIMEOUT) {
      if (!TerminateProcess(root_.Get(), kFailure)) {
        const DWORD error = GetLastError();
        const DWORD waited = WaitForSingleObject(root_.Get(), kDrainTimeoutMs);
        if (waited != WAIT_OBJECT_0) {
          status_.Error("TerminateProcess(root)",
                        waited == WAIT_FAILED ? GetLastError() : error);
          return false;
        }
      } else {
        const DWORD waited = WaitForSingleObject(root_.Get(), kDrainTimeoutMs);
        if (waited != WAIT_OBJECT_0) {
          status_.Error("WaitForUnresumedRoot",
                        waited == WAIT_FAILED ? GetLastError() : ERROR_TIMEOUT);
          return false;
        }
      }
    } else if (initial != WAIT_OBJECT_0) {
      status_.Error("WaitForSingleObject(root)", ERROR_INVALID_DATA);
      return false;
    }
    thread_.Reset();
    return true;
  }
  HANDLE QueryableJob() const {
#ifdef EPO_JOB_TEST
    if (restrictedQuery_) return restrictedQuery_.Get();
#endif
    return job_.Get();
  }
  void Inspections(unsigned count) {
    const ULONGLONG deadline = GetTickCount64() + kObservationTimeoutMs;
    for (unsigned i = 0; i < count; ++i) {
      RequireAlive(owner_.Get(), "ValidateOwner");
      RequireAlive(ancestor_.Get(), "ValidateAncestor");
      const Observation observation = Observe(QueryableJob(), deadline);
      if (!status_.Emit("{\"protocolVersion\":1,\"event\":\"inspect\"," +
                        IdentityFields(rootPid_) + ",\"activeProcesses\":" + Number(observation.active) +
                        ",\"pids\":" + PidsJson(observation.pids) + '}'))
        Fail("WriteFile(status)");
    }
  }
  Reason Wait(bool awaitingGo = false) {
    HANDLE events[] = {owner_.Get(), ancestor_.Get(), control_.Event(), root_.Get()};
    for (;;) {
      const DWORD wait = WaitForMultipleObjects(4, events, FALSE, 250);
      if (wait == WAIT_TIMEOUT) continue;
      if (wait == WAIT_OBJECT_0) return Reason::OwnerExit;
      if (wait == WAIT_OBJECT_0 + 1) return Reason::AncestorExit;
      if (wait == WAIT_OBJECT_0 + 2) {
        const ControlBatch batch = control_.Take();
        if (batch.error) Fail("ReadFile(control)", batch.error);
        // A stop request must not wait behind a batch of expensive inspections.
        if (batch.reason != Reason::None) return batch.reason;
        Inspections(batch.inspections);
        if (batch.go) {
          if (!awaitingGo) Fail("ControlProtocol(go)", ERROR_INVALID_DATA);
          RequireAlive(owner_.Get(), "ValidateOwner");
          RequireAlive(ancestor_.Get(), "ValidateAncestor");
          return Reason::None;
        }
      } else if (wait == WAIT_OBJECT_0 + 3) return Reason::Exited;
      else Fail("WaitForMultipleObjects", wait == WAIT_FAILED ? GetLastError() : ERROR_INVALID_DATA);
    }
  }
  bool Drain(DWORD exitCode) {
    if (!job_) return true;
    HANDLE terminableJob = job_.Get();
#ifdef EPO_JOB_TEST
    if (restrictedTerminate_) terminableJob = restrictedTerminate_.Get();
#endif
    if (!TerminateJobObject(terminableJob, exitCode)) {
      status_.Error("TerminateJobObject", GetLastError());
      // Close-on-last-handle still contains the target when Session unwinds.
      // It cannot turn the failed cleanup operation into an acknowledgement.
      return false;
    }
    const ULONGLONG deadline = GetTickCount64() + kDrainTimeoutMs;
    DWORD emptyObservations = 0;
    do {
      try {
        const Observation observation = Observe(QueryableJob(), deadline);
        if (observation.active == 0 && observation.pids.empty()) {
          if (++emptyObservations == kEmptyObservations) return true;
        } else emptyObservations = 0;
      } catch (const Failure& failure) {
        // An unstable snapshot may settle within the shared drain deadline.
        // A WinAPI query error or invalid accounting immediately fails closed.
        if (std::strcmp(failure.operation, "ObserveJobAccountingStable") != 0) {
          status_.Error(failure.operation, failure.error);
          return false;
        }
        emptyObservations = 0;
      }
      Sleep(10);
    } while (GetTickCount64() < deadline);
    status_.Error("WaitForJobEmptyStable", ERROR_TIMEOUT);
    return false;
  }
  const Options& options_;
  const Status& status_;
  Handle owner_;
  Handle ancestor_;
  Handle job_;
#ifdef EPO_JOB_TEST
  Handle restrictedQuery_;
  Handle restrictedTerminate_;
#endif
  Handle root_;
  Handle thread_;
  ControlReader control_;
  DWORD rootPid_ = 0;
};
}  // namespace

int wmain(int argc, wchar_t** argv) {
  SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
  DWORD exitCode = kFailure;
  const Status status(FindToken(argc, argv));
  try {
    const Options options = ParseOptions(argc, argv);
    Session session(options, status);
    try {
      exitCode = session.Run();
    } catch (const Failure& failure) {
      exitCode = session.Error(failure.operation, failure.error);
    } catch (const std::bad_alloc&) {
      exitCode = session.Error("MemoryAllocation", ERROR_NOT_ENOUGH_MEMORY);
    } catch (const std::exception&) {
      exitCode = session.Error("UnhandledException", ERROR_GEN_FAILURE);
    }
  } catch (const Failure& failure) {
    status.Error(failure.operation, failure.error);
  } catch (...) {
    status.Error("UnhandledException", ERROR_GEN_FAILURE);
  }
  // Returning int through the CRT would obscure the uint32 exit-code contract.
  ExitProcess(exitCode);
}
