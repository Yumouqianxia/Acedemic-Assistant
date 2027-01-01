import { ipcRenderer, contextBridge } from 'electron'
import type { HomeworkQuestion, HomeworkSolveResult } from '../src/types/ai-homework'

type MoodleUser = {
  username: string
  fullName: string
  siteName: string
  userId: number
}

type MoodleCourse = {
  id: number
  fullname: string
  shortname: string
  progress?: number | null
}

type MoodleProfile = {
  username: string
  fullName: string
  siteName: string
  lastSyncAt: string
  hasRememberedPassword: boolean
}

type MoodleSection = {
  id: number
  name: string
  moduleCount: number
  modules: Array<{
    id: number
    name: string
    modname: string
    url: string
    visible: boolean
    uservisible: boolean
    assignmentFiles?: Array<{
      filename: string
      filesize: number
      fileurl: string
      mimetype: string
    }>
    resources: Array<{
      type: string
      filename: string
      filesize: number
      mimetype: string
      isexternalfile: boolean
      fileurl: string
    }>
  }>
}

type QuizDetail = {
  id: number
  cmid: number
  name: string
  intro: string
  timeOpen: number
  timeClose: number
  timeLimit: number
  attemptsAllowed: number
  gradingMethod: string
  maxRawMark: number
  maxGrade: number
  bestGrade: number | null
  status: 'upcoming' | 'open' | 'in-progress' | 'finished' | 'closed'
  canAttempt: boolean
  viewUrl: string
  attempts: Array<{
    id: number
    attemptNumber: number
    state: string
    startedAt: number
    finishedAt: number
    rawMark: number | null
    grade: number | null
    reviewUrl: string
  }>
}

type AiApiMode = 'responses' | 'chat-completions'
type AiProviderConfig = {
  baseUrl: string
  model: string
  apiMode: AiApiMode
  hasApiKey: boolean
  secureStorageAvailable: boolean
}

type ThemeMode = 'light' | 'dark' | 'system'
type Language = 'zh-CN' | 'en-US'
type AutoSyncIntervalHours = 0 | 6 | 24
type AppPreferences = {
  language: Language
  themeMode: ThemeMode
  autoSyncIntervalHours: AutoSyncIntervalHours
  downloadDirectory: string | null
}

type NotebookCourse = {
  courseKey: string
  courseCode: string
  courseName: string
}

type NotebookItem = {
  id: string
  title: string
  file: string
  htmlFile: string
  sourceType: 'markdown' | 'html-import' | 'richtext'
  editor: 'markdown' | 'external-html' | 'richtext'
  importMode?: 'copy' | 'mirror'
  sourcePath?: string
  sourceDir?: string
  syncedAt?: string
  createdAt: string
  updatedAt: string
}

type NotebookIndex = {
  version: 1
  course: NotebookCourse
  items: NotebookItem[]
  updatedAt: string
}

type StudyTask = {
  id: number
  courseKey: string
  courseName: string
  title: string
  description: string
  scheduledDate: string
  startTime: string
  estimatedMinutes: number
  status: 'todo' | 'done'
  priority: 1 | 2 | 3
  noteId: string | null
  reminderAt: string | null
  reminderFiredAt: string | null
  completedAt: string | null
  createdAt: string
  updatedAt: string
}

type StudyTaskInput = Pick<StudyTask, 'title' | 'scheduledDate'> & Partial<Pick<StudyTask,
  'courseKey' | 'courseName' | 'description' | 'startTime' | 'estimatedMinutes' | 'priority' | 'noteId' | 'reminderAt'
>>

type FocusSession = {
  id: number
  taskId: number | null
  label: string
  mode: 'focus' | 'break'
  startedAt: string
  endsAt: string
  plannedSeconds: number
  status: 'active' | 'completed' | 'cancelled'
  endedAt: string | null
}

type PersonalExam = {
  id: number
  courseKey: string
  courseName: string
  examSession: string
  startsAt: string
  durationMinutes: number
  venue: string
  createdAt: string
}

type CsvTaskRow = StudyTaskInput & {
  rowNumber: number
  id?: number
  courseCode: string
  reminderEnabled: boolean
  errors: string[]
  warnings: string[]
  action: 'create' | 'update' | 'skip' | 'invalid'
}

type CsvPreview = {
  fileName: string
  headers: string[]
  rows: CsvTaskRow[]
  missingHeaders: string[]
}

type Request = import('../mcp/tools').AgentRequest
type Handler = (req: Request, ticket: string) => Promise<import('../mcp/tools').Reply>
const handlers = new Set<Handler>()
const activityHandlers = new Set<Handler>()
let navigating = false
const activeTickets = new Set<string>()
ipcRenderer.on('campus:cancel', (_event, ticket: string) => activeTickets.delete(ticket))
ipcRenderer.on('campus:request', async (_event, ticket: string, req: Request) => {
  const opening = req.name === 'open_activity'
  const target = opening ? activityHandlers : handlers
  if (navigating) {
    ipcRenderer.send('campus:reply', ticket, { code: 'BUSY', message: 'Wait for the activity to open.' })
    return
  }
  if (target.size !== 1 || handlers.size > 1) {
    ipcRenderer.send('campus:reply', ticket, { code: 'NO_PAGE', message: 'Open a single Moodle quiz or WeBWorK problem inside Acedemic Assistant.' })
    return
  }
  activeTickets.add(ticket)
  try {
    if (opening) {
      navigating = true
      if (handlers.size) {
        const state = await [...handlers][0]({ name: 'get_assistant_status' }, ticket)
        if (state.busy || state.dirty !== false) {
          ipcRenderer.send('campus:reply', ticket, { code: state.busy ? 'BUSY' : 'CHECK_PAGE', message: 'Check the open page for unsaved answers before switching activities.' })
          return
        }
      }
    }
    if (!activeTickets.has(ticket)) return
    const result = await [...target][0](req, ticket)
    if (activeTickets.has(ticket)) ipcRenderer.send('campus:reply', ticket, result)
  } catch {
    ipcRenderer.send('campus:reply', ticket, { code: 'PAGE_ERROR', message: 'Refresh the assignment and read the question again.' })
  } finally {
    if (opening) navigating = false
    activeTickets.delete(ticket)
  }
})

const electronAPI = {
  campusOnActivity(fn: Handler) {
    activityHandlers.add(fn)
    return () => { activityHandlers.delete(fn) }
  },
  campusOnRequest(fn: Handler) {
    handlers.add(fn)
    return () => { handlers.delete(fn) }
  },
  campusActive(ticket: string) { return activeTickets.has(ticket) },
  ping(message: string) {
    return ipcRenderer.invoke('ipc-test:ping', message)
  },
  appPlatform() {
    return ipcRenderer.invoke('app:platform') as Promise<string>
  },
  appVersion() {
    return ipcRenderer.invoke('app:get-version') as Promise<string>
  },
  appPreferencesGet() {
    return ipcRenderer.invoke('app:preferences:get') as Promise<AppPreferences>
  },
  appPreferencesUpdate(payload: Partial<AppPreferences>) {
    return ipcRenderer.invoke('app:preferences:update', payload) as Promise<AppPreferences>
  },
  aiHomeworkConfigGet() {
    return ipcRenderer.invoke('ai-homework:config:get') as Promise<AiProviderConfig>
  },
  aiHomeworkConfigSave(payload: {
    baseUrl: string
    model: string
    apiMode: AiApiMode
    apiKey?: string
    clearApiKey?: boolean
  }) {
    return ipcRenderer.invoke('ai-homework:config:save', payload) as Promise<AiProviderConfig>
  },
  aiHomeworkSolve(payload: { question: HomeworkQuestion; feedback?: string }) {
    const plainPayload = JSON.parse(JSON.stringify(payload)) as { question: HomeworkQuestion }
    return ipcRenderer.invoke('ai-homework:solve', plainPayload) as Promise<HomeworkSolveResult>
  },
  notebookCourseGet(payload: { course: NotebookCourse }) {
    return ipcRenderer.invoke('notebook:course:get', payload) as Promise<{
      index: NotebookIndex
      courseDir: string
    }>
  },
  notebookCreateMarkdown(payload: { course: NotebookCourse; title: string }) {
    return ipcRenderer.invoke('notebook:note:create-markdown', payload) as Promise<NotebookItem>
  },
  notebookImportHtml(payload: { course: NotebookCourse; filePath: string }) {
    return ipcRenderer.invoke('notebook:note:import-html', payload) as Promise<NotebookItem>
  },
  notebookImportHtmlFiles(payload: { course: NotebookCourse; filePaths: string[] }) {
    return ipcRenderer.invoke('notebook:notes:import-html', payload) as Promise<{
      items: NotebookItem[]
      copiedAssets: string[]
    }>
  },
  notebookImportHtmlDirectory(payload: { course: NotebookCourse; directory: string }) {
    return ipcRenderer.invoke('notebook:notes:import-html-directory', payload) as Promise<{
      items: NotebookItem[]
      copiedAssets: string[]
    }>
  },
  notebookReadNote(payload: { course: NotebookCourse; noteId: string }) {
    return ipcRenderer.invoke('notebook:note:read', payload) as Promise<{
      item: NotebookItem
      source: string
      html: string
    }>
  },
  notebookSaveMarkdown(payload: { course: NotebookCourse; noteId: string; title: string; source: string }) {
    return ipcRenderer.invoke('notebook:note:save-markdown', payload) as Promise<{
      item: NotebookItem
      html: string
    }>
  },
  notebookRenderNote(payload: { course: NotebookCourse; noteId: string }) {
    return ipcRenderer.invoke('notebook:note:render', payload) as Promise<string>
  },
  notebookRenderCourse(payload: { course: NotebookCourse }) {
    return ipcRenderer.invoke('notebook:course:render', payload) as Promise<{
      html: string
      filePath: string
    }>
  },
  notebookRenameNote(payload: { course: NotebookCourse; noteId: string; title: string }) {
    return ipcRenderer.invoke('notebook:note:rename', payload) as Promise<NotebookItem>
  },
  notebookDeleteNote(payload: { course: NotebookCourse; noteId: string }) {
    return ipcRenderer.invoke('notebook:note:delete', payload) as Promise<NotebookIndex>
  },
  notebookSyncSources(payload: { course: NotebookCourse; noteIds?: string[] }) {
    return ipcRenderer.invoke('notebook:sources:sync', payload) as Promise<{
      index: NotebookIndex
      synced: number
      skipped: number
      missing: Array<{ id: string; title: string; sourcePath: string }>
      copiedAssets: string[]
    }>
  },
  notebookReorderNotes(payload: { course: NotebookCourse; noteIds: string[] }) {
    return ipcRenderer.invoke('notebook:notes:reorder', payload) as Promise<NotebookIndex>
  },
  notebookOpenNote(payload: { course: NotebookCourse; noteId: string }) {
    return ipcRenderer.invoke('notebook:note:open', payload) as Promise<boolean>
  },
  notebookOpenCourse(payload: { course: NotebookCourse }) {
    return ipcRenderer.invoke('notebook:course:open', payload) as Promise<boolean>
  },
  notebookOpenCourseFolder(payload: { course: NotebookCourse }) {
    return ipcRenderer.invoke('notebook:course:open-folder', payload) as Promise<boolean>
  },
  studyTasksList(payload: { fromDate: string; toDate: string }) {
    return ipcRenderer.invoke('study:tasks:list', payload) as Promise<StudyTask[]>
  },
  studyTaskCreate(payload: StudyTaskInput) {
    return ipcRenderer.invoke('study:task:create', payload) as Promise<StudyTask>
  },
  studyTaskUpdate(payload: { id: number; patch: Partial<StudyTaskInput & { status: 'todo' | 'done' }> }) {
    return ipcRenderer.invoke('study:task:update', payload) as Promise<StudyTask>
  },
  studyTaskDelete(payload: { id: number }) {
    return ipcRenderer.invoke('study:task:delete', payload) as Promise<boolean>
  },
  studyCsvSaveTemplate() {
    return ipcRenderer.invoke('study:csv:save-template') as Promise<{ canceled: boolean; filePath: string | null }>
  },
  studyCsvExport() {
    return ipcRenderer.invoke('study:csv:export') as Promise<{ canceled: boolean; filePath: string | null; count: number }>
  },
  studyCalendarExportPdf() {
    return ipcRenderer.invoke('study:calendar:export-pdf') as Promise<{ canceled: boolean; filePath: string | null; count: number }>
  },
  studyCsvPreview(payload: { filePath: string }) {
    return ipcRenderer.invoke('study:csv:preview', payload) as Promise<CsvPreview>
  },
  studyCsvCommit(payload: { fileName: string; rows: CsvTaskRow[]; duplicateStrategy: 'skip' | 'update' | 'create' }) {
    return ipcRenderer.invoke('study:csv:commit', payload) as Promise<{
      batchId: string
      created: number
      updated: number
      skipped: number
    }>
  },
  studyCsvUndo(payload: { batchId: string }) {
    return ipcRenderer.invoke('study:csv:undo', payload) as Promise<{ restored: number }>
  },
  studyTasksBulkUpdate(payload: {
    ids: number[]
    operation: 'complete' | 'reopen' | 'move-days' | 'priority' | 'duration' | 'delete'
    value?: number
  }) {
    return ipcRenderer.invoke('study:tasks:bulk-update', payload) as Promise<{ changed: number }>
  },
  studyExamsList() {
    return ipcRenderer.invoke('study:exams:list') as Promise<PersonalExam[]>
  },
  studyExamCreate(payload: { courseKey?: string; courseName: string; examSession?: string; startsAt: string; durationMinutes?: number; venue?: string }) {
    return ipcRenderer.invoke('study:exam:create', payload) as Promise<PersonalExam>
  },
  studyExamDelete(payload: { id: number }) {
    return ipcRenderer.invoke('study:exam:delete', payload) as Promise<boolean>
  },
  studyFocusGetActive() {
    return ipcRenderer.invoke('study:focus:get-active') as Promise<FocusSession | null>
  },
  studyFocusStart(payload: { taskId?: number | null; label?: string; mode?: 'focus' | 'break'; durationSeconds?: number }) {
    return ipcRenderer.invoke('study:focus:start', payload) as Promise<FocusSession>
  },
  studyFocusStop(payload?: { status?: 'completed' | 'cancelled' }) {
    return ipcRenderer.invoke('study:focus:stop', payload) as Promise<FocusSession | null>
  },
  onStudyAlert(callback: (payload: { type: 'task' | 'focus'; task?: StudyTask; session?: FocusSession }) => void) {
    const listener = (_event: Electron.IpcRendererEvent, payload: { type: 'task' | 'focus'; task?: StudyTask; session?: FocusSession }) => callback(payload)
    ipcRenderer.on('study:alert', listener)
    return () => ipcRenderer.off('study:alert', listener)
  },
  onMainMessage(callback: (message: string) => void) {
    const listener = (_event: Electron.IpcRendererEvent, message: string) => callback(message)
    ipcRenderer.on('main-process-message', listener)
    return () => ipcRenderer.off('main-process-message', listener)
  },
  onUpdaterStatus(callback: (payload: {
    status: 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'not-available' | 'error'
    version?: string
    percent?: number
    message: string
  }) => void) {
    const listener = (_event: Electron.IpcRendererEvent, payload: {
      status: 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'not-available' | 'error'
      version?: string
      percent?: number
      message: string
    }) => callback(payload)
    ipcRenderer.on('updater:status', listener)
    return () => ipcRenderer.off('updater:status', listener)
  },
  moodleLogin(payload: { username: string; password: string; rememberPassword?: boolean }) {
    return ipcRenderer.invoke('moodle:login', payload) as Promise<MoodleUser>
  },
  moodleSync(payload?: { username?: string }) {
    return ipcRenderer.invoke('moodle:sync', payload) as Promise<{
      user: MoodleUser
      termLabel: string
      courses: MoodleCourse[]
      delta: {
        inserted: number
        updated: number
      }
    }>
  },
  moodleCourseContents(payload: { courseId: number; username?: string }) {
    return ipcRenderer.invoke('moodle:course:contents', payload) as Promise<MoodleSection[]>
  },
  moodleProfilesList() {
    return ipcRenderer.invoke('moodle:profiles:list') as Promise<MoodleProfile[]>
  },
  moodleProfileRemove(payload: { username: string }) {
    return ipcRenderer.invoke('moodle:profile:remove', payload) as Promise<boolean>
  },
  moodleCredentialGet(payload: { username: string }) {
    return ipcRenderer.invoke('moodle:credential:get', payload) as Promise<{
      username: string
      password: string | null
    }>
  },
  moodleLogout(payload?: { username?: string }) {
    return ipcRenderer.invoke('moodle:logout', payload) as Promise<boolean>
  },
  moodleSsoLogin() {
    return ipcRenderer.invoke('moodle:sso-login') as Promise<{
      username: string
      fullName: string
      siteName: string
      userId: number
    }>
  },
  moodleTimeline(payload?: { username?: string; daysAhead?: number }) {
    return ipcRenderer.invoke('moodle:timeline', payload) as Promise<Array<{
      id: number
      name: string
      description: string
      courseid: number
      coursename: string
      timestart: number
      timesort: number
      modulename: string
      cmid: number
      actionUrl: string
    }>>
  },
  moodleAssignmentDetailWithStatus(payload: { cmid: number; courseId: number; username?: string }) {
    return ipcRenderer.invoke('moodle:assignment:detail-with-status', payload) as Promise<{
      detail: {
        id: number
        cmid: number
        name: string
        intro: string
        duedate: number
        allowsubmissionsfromdate: number
        fileSubmissionEnabled: boolean
        maxFileSubmissions: number
        allowedFileTypes: string
        introAttachments: Array<{
          filename: string
          filesize: number
          fileurl: string
          mimetype: string
        }>
      }
      status: {
        status: string
        canSubmit: boolean
        canEdit: boolean
        submittedFiles: Array<{ filename: string; filesize: number; fileurl: string; mimetype?: string }>
        gradeText: string | null
        gradedAt: number | null
        grader: { id: number; fullName: string; email: string | null } | null
        feedbackFiles: Array<{ filename: string; filesize: number; fileurl: string; mimetype: string }>
      }
    }>
  },
  moodleAssignmentDetail(payload: { cmid: number; courseId: number; username?: string }) {
    return ipcRenderer.invoke('moodle:assignment:detail', payload) as Promise<{
      id: number
      cmid: number
      name: string
      intro: string
      duedate: number
      allowsubmissionsfromdate: number
      fileSubmissionEnabled: boolean
      maxFileSubmissions: number
      allowedFileTypes: string
      introAttachments: Array<{
        filename: string
        filesize: number
        fileurl: string
        mimetype: string
      }>
    }>
  },
  moodleAssignmentSubmissionStatus(payload: { assignId: number; username?: string }) {
    return ipcRenderer.invoke('moodle:assignment:submission-status', payload) as Promise<{
      status: string
      canSubmit: boolean
      canEdit: boolean
      submittedFiles: Array<{ filename: string; filesize: number; fileurl: string; mimetype?: string }>
      gradeText: string | null
      gradedAt: number | null
      grader: { id: number; fullName: string; email: string | null } | null
      feedbackFiles: Array<{ filename: string; filesize: number; fileurl: string; mimetype: string }>
    }>
  },
  moodleAssignmentUploadFile(payload: { filePath: string; username?: string }) {
    return ipcRenderer.invoke('moodle:assignment:upload-file', payload) as Promise<{
      itemid: number
      filename: string
      fileSize: number
    }>
  },
  moodleAssignmentSaveSubmission(payload: { assignId: number; draftItemId: number; username?: string }) {
    return ipcRenderer.invoke('moodle:assignment:save-submission', payload) as Promise<boolean>
  },
  moodleQuizDetail(payload: { cmid: number; courseId: number; username?: string }) {
    return ipcRenderer.invoke('moodle:quiz:detail', payload) as Promise<QuizDetail>
  },
  moodleQuizOpen(payload: { cmid: number; attemptId?: number }) {
    return ipcRenderer.invoke('moodle:quiz:open', payload) as Promise<boolean>
  },
  moodleQuizLaunchUrl(payload: { cmid: number; attemptId?: number }) {
    return ipcRenderer.invoke('moodle:quiz:launch-url', payload) as Promise<string>
  },
  moodleLtiLaunchUrl(payload: { cmid: number }) {
    return ipcRenderer.invoke('moodle:lti:launch-url', payload) as Promise<string>
  },
  openPdfViewer(payload: { url: string; title?: string }) {
    return ipcRenderer.invoke('file:open-pdf', payload) as Promise<boolean>
  },
  downloadAndOpenFile(payload: { url: string; filename?: string }) {
    return ipcRenderer.invoke('file:download-open', payload) as Promise<{ filePath: string }>
  },
  downloadCourseResources(payload: {
    targetDirectory: string
    courseName: string
    courseCode: string
    resources: Array<{
      sectionName: string
      moduleName: string
      filename: string
      fileurl: string
    }>
  }) {
    return ipcRenderer.invoke('file:download-course-resources', payload) as Promise<{
      courseDir: string
      total: number
      succeeded: number
      failed: number
      results: Array<{ filename: string; filePath: string | null; ok: boolean; error?: string }>
    }>
  },
  getDownloadDirectory() {
    return ipcRenderer.invoke('file:get-download-directory') as Promise<string>
  },
  setDownloadDirectory(payload: { directory: string | null }) {
    return ipcRenderer.invoke('file:set-download-directory', payload) as Promise<{
      directory: string
      isDefault: boolean
    }>
  },
  clearPreviewCache() {
    return ipcRenderer.invoke('file:clear-preview-cache') as Promise<{ removed: number }>
  },
  dialogOpenFile(options?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }) {
    return ipcRenderer.invoke('dialog:open-file', options) as Promise<{
      canceled: boolean
      filePaths: string[]
    }>
  },
  dialogOpenDirectory(options?: { title?: string }) {
    return ipcRenderer.invoke('dialog:open-directory', options) as Promise<{
      canceled: boolean
      filePaths: string[]
    }>
  },
  updaterCheckNow() {
    return ipcRenderer.invoke('updater:check-now') as Promise<{
      status: 'disabled' | 'available' | 'up-to-date' | 'error'
      message: string
      currentVersion: string
      nextVersion?: string
    }>
  },
  studentsAuthenticate() {
    return ipcRenderer.invoke('students:authenticate') as Promise<{
      authenticated: boolean
      reason?: string
      finalUrl?: string
    }>
  },
  studentsSync() {
    return ipcRenderer.invoke('students:sync') as Promise<{
      currentUrl: string
      semester: string
      semesterTechnion: string
      courses: Array<{ name: string; code: string; credits: number; grade: string | null }>
      exams: Array<{
        code: string
        course: string
        term: string
        startTime: string
        duration: string
        venue: string
      }>
      profile: {
        studentId: string
        programName: string
        chineseName: string
        pinyinName: string
        cohort: string
        gpa: string
        accumulatedCreditPoints: string
      } | null
      capturedAt: string
      delta: {
        courses: {
          inserted: number
          updated: number
        }
        exams: {
          inserted: number
          updated: number
          deleted: number
        }
      }
    }>
  },
  studentsImportTranscriptPdf(payload: { filePath: string }) {
    return ipcRenderer.invoke('students:transcript:import-pdf', payload) as Promise<{
      filePath: string
      studentName: string
      studentId: string
      programName: string
      gpa: string
      accumulatedCreditPoints: string
      courses: Array<{
        code: string
        name: string
        credits: number
        grade: string
        semesterLabel: string
        semesterTechnion: string
      }>
      delta: {
        inserted: number
        updated: number
      }
      importedAt: string
    }>
  },
  studentsSessionClear() {
    return ipcRenderer.invoke('students:session:clear') as Promise<boolean>
  },
  dashboardGet() {
    return ipcRenderer.invoke('dashboard:get') as Promise<{
      courses: Array<{
        courseKey: string
        courseCode: string
        courseName: string
        semesterLabel: string
        semesterTechnion: string
        credits: number | null
        grade: string | null
        moodleCourseId: number | null
        hasMoodle: boolean
        hasStudents: boolean
        updatedAt: string
      }>
      exams: Array<{
        semesterTechnion: string
        courseCode: string
        courseName: string
        examSession: string
        date: string
        time: string
        duration: string
        venue: string
      }>
      lastMoodleSyncAt: {
        at: string
        username: string
        termLabel: string
        count: number
      } | null
      lastStudentsSyncAt: {
        at: string
        semester: string
        semesterTechnion: string
        courseCount: number
        examCount: number
      } | null
      lastAutoSync: {
        trigger?: 'auto'
        at: string
        studentsError?: string | null
        error?: string
      } | null
    }>
  },
  windowMinimize() {
    return ipcRenderer.invoke('window:minimize') as Promise<void>
  },
  windowMaximize() {
    return ipcRenderer.invoke('window:maximize') as Promise<void>
  },
  windowClose() {
    return ipcRenderer.invoke('window:close') as Promise<void>
  },
  windowIsMaximized() {
    return ipcRenderer.invoke('window:is-maximized') as Promise<boolean>
  },
  dashboardSyncAll(payload?: { username?: string; trigger?: 'manual' | 'login' | 'auto' }) {
    return ipcRenderer.invoke('dashboard:sync-all', payload) as Promise<{
      trigger: 'manual' | 'login' | 'auto'
      at: string
      moodle: {
        user: MoodleUser
        termLabel: string
        courses: MoodleCourse[]
        delta: {
          inserted: number
          updated: number
        }
      }
      students: {
        currentUrl: string
        semester: string
        semesterTechnion: string
        courses: Array<{ name: string; code: string; credits: number; grade: string | null }>
        exams: Array<{
          code: string
          course: string
          term: string
          startTime: string
          duration: string
          venue: string
        }>
        profile: {
          studentId: string
          programName: string
          chineseName: string
          pinyinName: string
          cohort: string
          gpa: string
          accumulatedCreditPoints: string
        } | null
        capturedAt: string
        delta: {
          courses: {
            inserted: number
            updated: number
          }
          exams: {
            inserted: number
            updated: number
            deleted: number
          }
        }
      } | null
      studentsError: string | null
    }>
  },
}

contextBridge.exposeInMainWorld('electronAPI', electronAPI)

// --------- Expose some API to the Renderer process ---------
contextBridge.exposeInMainWorld('ipcRenderer', {
  on(...args: Parameters<typeof ipcRenderer.on>) {
    const [channel, listener] = args
    return ipcRenderer.on(channel, (event, ...args) => listener(event, ...args))
  },
  off(...args: Parameters<typeof ipcRenderer.off>) {
    const [channel, ...omit] = args
    return ipcRenderer.off(channel, ...omit)
  },
  send(...args: Parameters<typeof ipcRenderer.send>) {
    const [channel, ...omit] = args
    return ipcRenderer.send(channel, ...omit)
  },
  invoke(...args: Parameters<typeof ipcRenderer.invoke>) {
    const [channel, ...omit] = args
    return ipcRenderer.invoke(channel, ...omit)
  },

  // You can expose other APTs you need here.
  // ...
})
