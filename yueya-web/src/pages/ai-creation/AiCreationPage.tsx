import { RetryModelsDialog, type ModelSelection } from './ModelSelection'
import { ApiError } from '../../api/client'
import { useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  Download,
  Eye,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Volume2,
  X,
} from 'lucide-react'
import AiStudioView from './AiStudioView'
import CreateAiDialog, { type CreateAiPayload } from './CreateAiDialog'
import {
  filterProjects,
  formatProjectTime,
  useAiCreationController,
} from './projectStore'
import { AI_CREATION_TYPE_LABEL, type AiCreationProject } from './types'

export default function AiCreationPage() {
  const controller = useAiCreationController()
  const {
    projects,
    activeProject,
    activeBundle,
    isOpen,
    bundles,
    coverUrls,
    playingBoxId,
    playingProjectId,
    playbackMessage,
    createProject,
    openProject,
    closeStudio,
    retryProject,
    deleteProject,
    ensureCoverLoaded,
    ensureRestored,
    regenerateImage,
    refreshPreviewOverlay,
    exportBundle,
    downloadSavedBundle,
    downloadOriginalPng,
    playBoxAudio,
    stopAudio,
  } = controller

  const [retryTarget, setRetryTarget] = useState<{ project: AiCreationProject; imageOnly: boolean } | null>(null)
  const [search, setSearch] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<AiCreationProject | null>(null)
  const [pendingSwitchTarget, setPendingSwitchTarget] = useState<AiCreationProject | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // 为已完成且尚无缓存封面的卡片拉取 ai-cover.png
  useEffect(() => {
    for (const p of projects) {
      if (p.status === 'completed' && !bundles[p.id]?.coverUrl && !coverUrls[p.id]) {
        void ensureCoverLoaded(p.id)
      }
    }
  }, [projects, bundles, coverUrls, ensureCoverLoaded])

  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), 4000)
    return () => clearTimeout(t)
  }, [notice])

  useEffect(() => {
    if (!error) return
    const t = setTimeout(() => setError(null), 5000)
    return () => clearTimeout(t)
  }, [error])

  // 区分大小写的搜索筛选（仅匹配 title 或「一词百练」）
  const visibleProjects = useMemo(() => filterProjects(projects, search), [projects, search])
  const trimmedSearch = search.trim()
  const isSearching = trimmedSearch.length > 0

  function handleCreateSubmit(payload: CreateAiPayload) {
    setError(null)
    createProject(payload)
    setCreateOpen(false)
    setNotice(`已开始后台制作「${payload.topic}」`)
  }

  function handleOpenCard(target: AiCreationProject) {
    // 切卡片保护：若当前选中项目仍在制作中且切换到另一张卡片，先弹确认框
    if (activeProject && activeProject.status === 'processing' && activeProject.id !== target.id) {
      setPendingSwitchTarget(target)
      return
    }
    openProject(target.id)
  }

  function handleConfirmSwitch() {
    if (!pendingSwitchTarget) return
    const target = pendingSwitchTarget
    setPendingSwitchTarget(null)
    openProject(target.id)
  }

  function handleRetryCard(p: AiCreationProject) {
    setError(null)
    setRetryTarget({ project: p, imageOnly: false })
  }

  async function redraw(project: AiCreationProject, selection?: ModelSelection) {
    try {
      await regenerateImage(project.id, selection)
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setRetryTarget({ project, imageOnly: true })
      setError(e instanceof Error ? e.message : '重新生成插画失败')
    }
  }

  const retryDialog = retryTarget && <RetryModelsDialog initial={retryTarget.project} imageOnly={retryTarget.imageOnly}
    onClose={() => setRetryTarget(null)} onRun={models => {
      const { project, imageOnly } = retryTarget
      setError(null)
      setRetryTarget(null)
      if (imageOnly) void redraw(project, models)
      else retryProject(project.id, { openStudio: isOpen, models })
    }} />

  function handleConfirmDelete() {
    if (!pendingDelete) return
    const target = pendingDelete
    setPendingDelete(null)
    deleteProject(target.id)
    setNotice(`已从列表移除「${target.title}」`)
  }

  async function handleDownloadBundle(p: AiCreationProject) {
    setError(null)
    try {
      await downloadSavedBundle(p.id)
      setNotice(`已开始下载 ${p.lastBundlePath || '点读包'}`)
    } catch (e) {
      setError((e as Error).message || '下载点读包失败')
    }
  }

  // 制作页作为列表页内的切换视图；点「返回列表」只关闭面板不中止后台任务
  if (isOpen && activeProject) {
    return (
      <>
        {retryDialog}
        {error && <p role="alert" className="fixed right-4 top-4 z-[110] rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>}
        <AiStudioView
          key={activeProject.id}
          project={activeProject}
          runtime={activeBundle}
          playingBoxId={playingProjectId === activeProject.id ? playingBoxId : null}
          audioNotice={
            playingProjectId === activeProject.id
              ? playbackMessage
              : playingProjectId === null && playbackMessage && playbackMessage !== '播放完成'
                ? playbackMessage
                : null
          }
          onBack={() => {
            stopAudio()
            closeStudio()
          }}
          onRetry={() => handleRetryCard(activeProject)}
          onRegenerate={() => redraw(activeProject)}
          onReloadMapping={async () => {
            await ensureRestored(activeProject.id)
          }}
          onRefreshOverlay={(aux) => refreshPreviewOverlay(activeProject.id, aux)}
          onDownloadOriginalPng={() => downloadOriginalPng(activeProject.id)}
          onPlayBox={(box) => playBoxAudio(activeProject.id, box)}
          onExportBundle={async () => {
            const res = await exportBundle(activeProject.id)
            if (!res.ok) {
              throw new Error(res.error || '导出点读包失败')
            }
          }}
          onDownloadSavedBundle={() => handleDownloadBundle(activeProject)}
        />
      </>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas">
      {/* 顶栏：标题 + 搜索 + 新建项目 */}
      <header className="sticky top-0 z-10 border-b border-canvas-line bg-canvas/85 backdrop-blur">
        <div className="mx-auto flex h-16 w-full max-w-7xl items-center gap-3 px-8">
          <div className="flex shrink-0 items-center gap-2">
            <h1 className="text-xl font-bold leading-none text-ink">自制教辅</h1>
            {projects.length > 0 && (
              <span className="rounded-full bg-canvas-fill px-2.5 py-0.5 text-xs font-semibold tabular-nums text-ink-soft">
                {projects.length}
              </span>
            )}
          </div>

          {/* 搜索框 */}
          <label className="ml-2 flex h-9 w-56 min-w-32 shrink items-center gap-2 rounded-full border border-card-line bg-white px-3.5 text-ink-faint transition-colors focus-within:border-card-line-hover xl:w-72">
            <Search size={15} className="shrink-0" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索项目 / 主题词..."
              className="w-full min-w-0 bg-transparent text-sm text-ink outline-none placeholder:text-ink-faint"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                aria-label="清空搜索"
                className="text-ink-faint hover:text-ink"
              >
                <X size={14} />
              </button>
            )}
          </label>

          {/* 右侧：新建项目 */}
          <div className="ml-auto flex shrink-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-amber-600 px-4 text-sm font-bold text-white shadow-sm transition-colors hover:bg-amber-700"
            >
              <Plus size={16} />
              新建项目
            </button>
          </div>
        </div>
      </header>

      {/* 内容滚动区 */}
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-7xl px-8 pb-20 pt-7">
          {error && (
            <div className="mb-4 flex items-center justify-between rounded-2xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700">
              <span className="flex items-center gap-2">
                <AlertCircle size={16} />
                {error}
              </span>
              <button type="button" onClick={() => setError(null)} className="text-rose-400 hover:text-rose-700">
                <X size={15} />
              </button>
            </div>
          )}

          {notice && (
            <div className="mb-4 flex items-center justify-between rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-700">
              <span>{notice}</span>
              <button type="button" onClick={() => setNotice(null)} className="text-emerald-400 hover:text-emerald-700">
                <X size={15} />
              </button>
            </div>
          )}

          {/* 空态：无项目 */}
          {projects.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-28 text-center">
              <div className="mb-5 flex h-20 w-20 items-center justify-center rounded-3xl bg-amber-50 text-amber-500 shadow-xs ring-1 ring-amber-100">
                <Sparkles size={36} />
              </div>
              <h2 className="text-lg font-bold text-ink">还没有制作项目</h2>
              <p className="mt-2 max-w-sm text-sm leading-relaxed text-ink-soft">
                输入一个英文主题词，AI 将为你拓展 7 组高频分支词汇、绘制插画导图并自动配音铺码。
              </p>
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="mt-6 flex items-center gap-1.5 rounded-full bg-amber-600 px-5 py-2.5 text-sm font-bold text-white shadow-sm transition-colors hover:bg-amber-700"
              >
                <Plus size={16} />
                新建第一个项目
              </button>
            </div>
          ) : visibleProjects.length === 0 ? (
            /* 非空搜索无匹配 */
            <div className="flex flex-col items-center justify-center py-28 text-center">
              <div className="mb-5 flex h-20 w-20 items-center justify-center rounded-3xl bg-canvas-fill text-ink-faint">
                <Search size={32} />
              </div>
              <h2 className="text-lg font-bold text-ink">没有匹配的项目</h2>
              <p className="mt-2 max-w-sm text-sm text-ink-soft">
                未找到与「{trimmedSearch}」匹配的项目标题或类型（区分大小写），请调整关键词或新建项目。
              </p>
              {isSearching && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="mt-5 rounded-full border border-card-line bg-white px-4 py-2 text-sm font-semibold text-ink-muted transition-colors hover:border-card-line-hover hover:text-ink"
                >
                  清空搜索条件
                </button>
              )}
            </div>
          ) : (
            /* 响应式卡片网格：1 / 2 / 3 / 4 列 */
            <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {visibleProjects.map((project) => {
                const coverUrl = bundles[project.id]?.coverUrl ?? coverUrls[project.id] ?? null
                const isActive = activeProject?.id === project.id
                return (
                  <AiProjectCard
                    key={project.id}
                    project={project}
                    coverUrl={coverUrl}
                    isActive={isActive}
                    onOpen={() => handleOpenCard(project)}
                    onRetry={() => handleRetryCard(project)}
                    onDelete={() => setPendingDelete(project)}
                    onDownloadBundle={() => void handleDownloadBundle(project)}
                  />
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* 新建项目弹窗 */}
      {retryDialog}
      {createOpen && <CreateAiDialog open onClose={() => setCreateOpen(false)} onCreate={handleCreateSubmit} />}

      {/* 切卡片保护确认弹窗 */}
      {pendingSwitchTarget && (
        <div
          className="fixed inset-0 z-[110] flex items-center justify-center bg-ink/40 p-4 backdrop-blur-[2px]"
          onClick={() => setPendingSwitchTarget(null)}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="w-full max-w-[400px] overflow-hidden rounded-3xl border border-card-line bg-white shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 pb-4 pt-6">
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-amber-50 text-amber-600">
                <Loader2 size={22} className="animate-spin" />
              </div>
              <h3 className="text-base font-bold text-ink">切换项目确认</h3>
              <p className="mt-2 text-sm leading-relaxed text-ink-soft">
                当前项目仍在制作中，确认切换到其他项目吗？
              </p>
              <p className="mt-1.5 text-xs text-ink-faint">
                切换后原项目仍会在后台继续运行，随时可以回来查看进度。
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-canvas-line bg-canvas/60 px-6 py-4">
              <button
                type="button"
                onClick={() => setPendingSwitchTarget(null)}
                className="rounded-full px-4 py-2 text-sm font-medium text-ink-muted transition-colors hover:bg-canvas-fill hover:text-ink"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleConfirmSwitch}
                className="rounded-full bg-amber-600 px-5 py-2 text-sm font-bold text-white shadow-sm transition-colors hover:bg-amber-700"
              >
                确认切换
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 删除二次确认弹窗 */}
      {pendingDelete && (
        <div
          className="fixed inset-0 z-[110] flex items-center justify-center bg-ink/40 p-4 backdrop-blur-[2px]"
          onClick={() => setPendingDelete(null)}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="w-full max-w-[400px] overflow-hidden rounded-3xl border border-card-line bg-white shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 pb-4 pt-6">
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-rose-50 text-rose-500">
                <Trash2 size={20} />
              </div>
              <h3 className="text-base font-bold text-ink">删除项目「{pendingDelete.title}」</h3>
              <p className="mt-2 text-sm leading-relaxed text-ink-soft">
                确认移除该项目记录吗？此操作仅从列表删除索引，不会删除已导出的点读包文件。
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-canvas-line bg-canvas/60 px-6 py-4">
              <button
                type="button"
                onClick={() => setPendingDelete(null)}
                className="rounded-full px-4 py-2 text-sm font-medium text-ink-muted transition-colors hover:bg-canvas-fill hover:text-ink"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                className="rounded-full bg-rose-600 px-5 py-2 text-sm font-bold text-white shadow-sm transition-colors hover:bg-rose-700"
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

interface CardProps {
  project: AiCreationProject
  coverUrl: string | null
  isActive: boolean
  onOpen: () => void
  onRetry: () => void
  onDelete: () => void
  onDownloadBundle: () => void
}

function AiProjectCard({
  project,
  coverUrl,
  isActive,
  onOpen,
  onRetry,
  onDelete,
  onDownloadBundle,
}: CardProps) {
  const isProcessing = project.status === 'processing'
  const isCompleted = project.status === 'completed'
  const isFailed = project.status === 'failed'

  return (
    <article
      className={`group flex flex-col overflow-hidden rounded-3xl border bg-white transition-all ${
        isActive && isProcessing
          ? 'border-amber-400 ring-2 ring-amber-100 ring-offset-2 ring-offset-canvas'
          : 'border-card-line hover:border-card-line-hover hover:shadow-md'
      }`}
    >
      {/* 封面预览区：点击可进入制作页 */}
      <div
        onClick={onOpen}
        className="relative aspect-[4/5] w-full cursor-pointer overflow-hidden border-b border-canvas-line bg-[#f8f4ea]"
      >
        {isCompleted && coverUrl ? (
          <img
            src={coverUrl}
            alt={project.title}
            className="h-full w-full object-cover object-top transition-transform duration-500 group-hover:scale-[1.04]"
          />
        ) : isProcessing ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-gradient-to-br from-amber-50/90 via-[#faf6ec] to-orange-50/70 px-5 text-center">
            <div className="relative flex h-14 w-14 items-center justify-center rounded-2xl bg-white text-amber-600 shadow-sm">
              <Sparkles size={26} className="animate-pulse" />
              <span className="absolute -right-1 -top-1 flex h-4 w-4">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
                <span className="relative inline-flex h-4 w-4 rounded-full bg-amber-500" />
              </span>
            </div>
            <div className="text-sm font-bold text-ink">正在制作导图…</div>
            <p className="line-clamp-2 text-xs leading-relaxed text-amber-800/80">
              {project.stage || '后台自动生成词表与插画中'}
            </p>
          </div>
        ) : isFailed ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2.5 bg-gradient-to-br from-rose-50/80 to-canvas px-5 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white text-rose-500 shadow-xs">
              <AlertCircle size={24} />
            </div>
            <div className="text-sm font-bold text-rose-700">制作失败</div>
            <p className="line-clamp-3 text-xs leading-relaxed text-rose-600/90" title={project.error}>
              {project.error || '生成过程出现异常，请点击下方重新制作'}
            </p>
          </div>
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-ink-faint">
            <Sparkles size={36} className="opacity-40" />
            <span className="text-xs">点击查看导图预览</span>
          </div>
        )}

        {/* 左上类型徽章 */}
        <span className="pointer-events-none absolute left-3.5 top-3.5 rounded-full bg-white/90 px-2.5 py-1 text-[11px] font-bold text-amber-800 shadow-xs backdrop-blur-sm">
          {AI_CREATION_TYPE_LABEL}
        </span>

        {/* 右上状态徽章 */}
        <span
          className={`pointer-events-none absolute right-3.5 top-3.5 flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold shadow-xs backdrop-blur-sm ${
            isCompleted
              ? 'bg-emerald-600/90 text-white'
              : isFailed
                ? 'bg-rose-500/90 text-white'
                : 'bg-amber-500/95 text-white'
          }`}
        >
          {isProcessing && <Loader2 size={11} className="animate-spin" />}
          {isCompleted && <CheckCircle2 size={11} />}
          {isFailed && <AlertCircle size={11} />}
          {isProcessing ? '制作中…' : isCompleted ? '已完成' : '制作失败'}
        </span>

        {/* 制作中底部进度条 */}
        {isProcessing && (
          <div className="absolute inset-x-0 bottom-0 h-1 overflow-hidden bg-amber-100">
            <div className="h-full w-2/3 animate-pulse rounded-full bg-amber-500" />
          </div>
        )}
      </div>

      {/* 卡片主体信息 */}
      <div className="flex flex-1 flex-col px-5 pb-4 pt-3.5">
        <div className="flex items-start justify-between gap-2">
          <h3
            onClick={onOpen}
            title={project.title}
            className="min-w-0 flex-1 cursor-pointer truncate text-base font-bold text-ink transition-colors group-hover:text-amber-700"
          >
            {project.title}
          </h3>
        </div>

        <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-ink-soft">
          <span className="flex items-center gap-1 truncate">
            <Volume2 size={12} className="shrink-0 text-ink-faint" />
            {project.ttsVoice} · {project.ttsSpeed.toFixed(1)}×
          </span>
          <span className="shrink-0 tabular-nums text-[11px] text-ink-faint">
            {formatProjectTime(project.createdAt)}
          </span>
        </div>

        {/* 已导出文件名徽章（点击直接下载） */}
        {project.lastBundlePath && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onDownloadBundle()
            }}
            title={`点击下载已保存的点读包：${project.lastBundlePath}`}
            className="mt-2.5 flex w-full items-center gap-1.5 rounded-xl border border-emerald-200/80 bg-emerald-50/70 px-2.5 py-1.5 text-left text-[11px] font-semibold text-emerald-800 transition-colors hover:bg-emerald-100/80"
          >
            <Download size={12} className="shrink-0 text-emerald-600" />
            <span className="min-w-0 flex-1 truncate">{project.lastBundlePath}</span>
          </button>
        )}

        {/* 底部操作栏 */}
        <div className="mt-auto pt-3.5">
          <div className="flex items-center gap-2 border-t border-canvas-line pt-3.5">
            {isFailed ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onRetry()
                }}
                className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-xl bg-amber-600 px-3 text-xs font-bold text-white shadow-2xs transition-colors hover:bg-amber-700"
              >
                <RefreshCw size={13} />
                重新制作
              </button>
            ) : (
              <button
                type="button"
                onClick={onOpen}
                className={`flex h-8 flex-1 items-center justify-center gap-1.5 rounded-xl px-3 text-xs font-bold transition-colors ${
                  isCompleted
                    ? 'bg-canvas-fill text-ink hover:bg-amber-100 hover:text-amber-900'
                    : 'bg-amber-50 text-amber-800 hover:bg-amber-100'
                }`}
              >
                <Eye size={13} />
                {isCompleted ? '进入预览' : '查看制作'}
              </button>
            )}

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onDelete()
              }}
              title="删除项目"
              aria-label={`删除项目 ${project.title}`}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-ink-faint transition-colors hover:bg-rose-50 hover:text-rose-600"
            >
              <Trash2 size={14} />
            </button>
          </div>
        </div>
      </div>
    </article>
  )
}
