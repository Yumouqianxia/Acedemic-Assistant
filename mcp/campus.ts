import type { DashboardDb } from '../electron/dashboard-db'
import type { StudyDb } from '../electron/study-db'
import type { MoodleService } from '../electron/services/moodle-service'
import type { NotebookService } from '../electron/notebook-service'
import { fail, type AgentRequest, type Reply, type ToolName } from './tools'

type Services = {
  dashboardDb: DashboardDb; moodleService: MoodleService; study: StudyDb; notes: NotebookService
  pdfText: (data: Buffer) => Promise<string>
  configured: boolean; homework: (req: AgentRequest, signal: AbortSignal) => Promise<Reply>
}
type Input = Omit<AgentRequest, 'name'> & {
  moduleId: number; filename: string; offset?: number
  courseKey: string; courseId: number; days?: number; from: string; to: string; query?: string; noteId?: string
}

// Only project public fields. Moodle resource URLs include session tokens.
export async function dispatch(s: Services, name: ToolName, a: Input, signal: AbortSignal): Promise<Reply> {
  const snapshot = () => s.dashboardDb.getDashboardSnapshot()
  const ok = (data: unknown) => ({ code: 'OK', data })
  switch (name) {
    case 'list_courses':
      return ok(snapshot().courses.map(c => ({ courseKey: c.courseKey, name: c.courseName,
        code: c.courseCode, semester: c.semesterLabel, courseId: c.moodleCourseId })))
    case 'get_grades':
      return ok(snapshot().courses.filter(c => c.grade != null).map(c => ({
        name: c.courseName, code: c.courseCode, grade: c.grade, credits: c.credits, semester: c.semesterLabel,
      })))
    case 'get_exam_schedule':
      return ok({ school: snapshot().exams, personal: s.study.listPersonalExams() })
    case 'get_study_plan':
      if (a.from > a.to) return fail('INVALID', 'Expected from <= to.')
      return ok(s.study.listTasks(a.from, a.to).slice(0, 300).map(t => ({
        title: t.title, course: t.courseName, date: t.scheduledDate, time: t.startTime, status: t.status, priority: t.priority,
      })))
    case 'list_assignments': {
      const events = await s.moodleService.getTimeline({ daysAhead: a.days ?? 30 })
      return ok(events.map(e => ({ name: e.name, course: e.coursename, courseId: e.courseid,
        cmid: e.cmid, type: e.modulename, timeUnix: e.timesort })))
    }
    case 'get_course_content': {
      const sections = await s.moodleService.courseContents({ courseId: a.courseId })
      return ok(sections.map(section => ({ name: section.name, modules: section.modules
        .filter(m => m.uservisible !== false && m.visible !== false)
        .map(m => ({ id: m.id, name: m.name, type: m.modname,
          files: [...m.resources, ...m.assignmentFiles].map(f => f.filename) })) })))
    }
    case 'get_course_material': {
      const sections = await s.moodleService.courseContents({ courseId: a.courseId })
      const module = sections.flatMap(section => section.modules).find(m => m.id === a.moduleId
        && m.uservisible !== false && m.visible !== false)
      const files = module && [...module.resources, ...module.assignmentFiles].filter(f => f.filename === a.filename)
      if (files?.length !== 1) return fail('UNKNOWN_FILE', 'Use one exact filename and module ID.')
      const file = files[0]
      const url = new URL(file.fileurl)
      if (url.origin !== 'https://moodle.gtiit.edu.cn' || !/^\/moodle\/(?:webservice\/)?pluginfile\.php\//.test(url.pathname)
        || url.username || url.password || !/\.(pdf|txt|md|csv)$/i.test(file.filename)) {
        return fail('UNSUPPORTED_FILE', 'Only direct Moodle PDF, TXT, MD or CSV course files are supported.')
      }
      const max = 12 * 1024 * 1024
      if (file.filesize > max) return fail('TOO_LARGE', 'File exceeds 12 MiB.')
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) })
      if (!response.ok || !response.body || response.headers.get('content-type')?.includes('text/html')) {
        return fail('UNAVAILABLE', 'Check Moodle sign-in and course access.')
      }
      const reader = response.body.getReader()
      const parts: Buffer[] = []
      let bytes = 0
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        bytes += value.length
        if (bytes > max) { await reader.cancel(); return fail('TOO_LARGE', 'File exceeds 12 MiB.') }
        parts.push(Buffer.from(value))
      }
      const data = Buffer.concat(parts)
      const pdf = /\.pdf$/i.test(file.filename)
      if (pdf && data.subarray(0, 5).toString() !== '%PDF-') return fail('UNAVAILABLE', 'PDF data unavailable.')
      const text = pdf ? await s.pdfText(data) : data.toString('utf8')
      const offset = a.offset ?? 0
      return ok({ filename: a.filename, text: text.slice(offset, offset + 24000),
        nextOffset: offset + 24000 < text.length ? offset + 24000 : null })
    }
    case 'search_notes': {
      const c = snapshot().courses.find(c => c.courseKey === a.courseKey)
      if (!c) return fail('UNKNOWN_COURSE', 'Use a courseKey from list_courses.')
      const course = { courseKey: c.courseKey, courseCode: c.courseCode, courseName: c.courseName }
      const { index } = await s.notes.getCourse({ course })
      const list = index.items.filter(n => n.title.toLowerCase().includes((a.query || '').toLowerCase()))
      if (!a.noteId) return ok(list.map(n => ({ noteId: n.id, title: n.title })))
      if (!list.some(n => n.id === a.noteId)) return fail('UNKNOWN_NOTE', 'Choose a note from the list.')
      const note = await s.notes.readNote({ course, noteId: a.noteId })
      return ok({ source: note.source.slice(0, 48000), truncated: note.source.length > 48000 })
    }
    case 'get_assistant_status': {
      const page = await s.homework({ name }, signal)
      return { code: 'OK', desktop: 'connected', builtinConfigured: s.configured, page }
    }
    case 'start_webwork_run':
    case 'get_webwork_run':
    case 'stop_webwork_run':
    case 'submit_webwork_answer':
    case 'open_activity':
    case 'list_webwork_sets':
    case 'open_webwork_set':
    case 'list_webwork_problems':
    case 'open_webwork_problem':
    case 'next_question':
    case 'get_question':
    case 'solve_current_question':
    case 'answer_question':
      return s.homework({ ...a, name }, signal)
  }
}
