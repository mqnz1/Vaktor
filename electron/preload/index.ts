import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { IPC } from '../shared/contract.js';
import type {
  ApiKeyEntry,
  AppInfo,
  AppUpdate,
  ApprovalRequest,
  ChatAgentEvent,
  ChatDone,
  ChatErrorEvent,
  ChatNoticeEvent,
  ChatRevertResult,
  ChatUndoResult,
  ChatTokenEvent,
  CmdResult,
  CommandResult,
  CustomProviderView,
  ProviderBackupView,
  ProviderModelsProgressEvent,
  ProviderModelsTestResponse,
  ProvidersChangedEvent,
  HistoryConversation,
  ImageAttachment,
  DocumentExtractionResult,
  LearnedMemoryView,
  SkillsView,
  LocalModelInfo,
  LocalModelProgress,
  ModelOption,
  OrchestratorPlanResult,
  OrchestratorRunResult,
  OrchestrationEvent,
  PermissionState,
  SpeechResult,
  TranscriptionResult,
  UiMessage,
  VaktorApi,
  VideoAnalysis,
} from '../shared/contract.js';

function on<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: VaktorApi = {
  info: () => ipcRenderer.invoke(IPC.info) as Promise<AppInfo>,
  reloadEngine: () => ipcRenderer.invoke(IPC.reloadEngine) as Promise<AppInfo>,
  chooseWorkdir: () => ipcRenderer.invoke(IPC.chooseWorkdir) as Promise<AppInfo | null>,
  windowMinimize: () => ipcRenderer.send(IPC.windowMinimize),
  windowMaximize: () => ipcRenderer.send(IPC.windowMaximize),
  windowClose: () => ipcRenderer.send(IPC.windowClose),
  send: (text, messageId, images?: ImageAttachment[]) =>
    ipcRenderer.invoke(IPC.chatSend, text, messageId, images) as Promise<{ runId: string }>,
  cancel: () => ipcRenderer.invoke(IPC.chatCancel) as Promise<void>,
  newChat: () => ipcRenderer.invoke(IPC.chatNew) as Promise<void>,
  hydrate: () => ipcRenderer.invoke(IPC.chatHydrate) as Promise<UiMessage[]>,
  revertMessage: messageId =>
    ipcRenderer.invoke(IPC.chatRevert, messageId) as Promise<ChatRevertResult>,
  undoTurn: runId =>
    ipcRenderer.invoke(IPC.chatUndoTurn, runId) as Promise<ChatUndoResult>,
  imageRead: path => ipcRenderer.invoke(IPC.imageRead, path) as Promise<string | null>,
  saveMediaAs: (sourcePath, defaultName) =>
    ipcRenderer.invoke(IPC.mediaSaveAs, sourcePath, defaultName) as Promise<{ saved: boolean }>,
  copyMediaImage: sourcePath =>
    ipcRenderer.invoke(IPC.mediaCopyImage, sourcePath) as Promise<{ copied: boolean }>,
  listLocalModels: () => ipcRenderer.invoke(IPC.localModelsList) as Promise<LocalModelInfo[]>,
  pullLocalModel: async (id, onProgress) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: LocalModelProgress): void => {
      if (payload.id === id) onProgress(payload);
    };
    ipcRenderer.on(IPC.localModelPull, listener);
    try {
      return await ipcRenderer.invoke(IPC.localModelPull, id) as Promise<LocalModelInfo[]>;
    } finally {
      ipcRenderer.removeListener(IPC.localModelPull, listener);
    }
  },
  runCommand: text => ipcRenderer.invoke(IPC.commandRun, text) as Promise<CommandResult>,
  generateOrchestrationPlan: taskPrompt =>
    ipcRenderer.invoke(IPC.orchestratorPlan, taskPrompt) as Promise<OrchestratorPlanResult>,
  runOrchestration: request =>
    ipcRenderer.invoke(IPC.orchestratorRun, request) as Promise<OrchestratorRunResult>,
  appendAssistantMessage: (text, model) =>
    ipcRenderer.invoke(IPC.chatAppendAssistant, text, model) as Promise<UiMessage>,
  listModels: () => ipcRenderer.invoke(IPC.modelsList) as Promise<ModelOption[]>,
  selectModel: id => ipcRenderer.invoke(IPC.modelsSelect, id) as Promise<AppInfo>,
  listMcpServers: () => ipcRenderer.invoke(IPC.mcpList) as Promise<Array<Record<string, unknown>>>,
  saveMcpServer: config => ipcRenderer.invoke(IPC.mcpSave, config) as Promise<void>,
  connectMcpServer: name => ipcRenderer.invoke(IPC.mcpConnect, name) as Promise<void>,
  disconnectMcpServer: name => ipcRenderer.invoke(IPC.mcpDisconnect, name) as Promise<void>,
  removeMcpServer: name => ipcRenderer.invoke(IPC.mcpRemove, name) as Promise<void>,
  reloadMcpServers: () => ipcRenderer.invoke(IPC.mcpReload) as Promise<Array<Record<string, unknown>>>,
  openMcpConfig: () => ipcRenderer.invoke(IPC.mcpOpenConfig) as Promise<{ ok: boolean; path: string; error?: string }>,
  respondApproval: (id, approved) => ipcRenderer.send(IPC.approvalRespond, id, approved),
  listHistory: () => ipcRenderer.invoke(IPC.historyList) as Promise<HistoryConversation[]>,
  openHistory: id => ipcRenderer.invoke(IPC.historyOpen, id) as Promise<UiMessage[]>,
  deleteHistory: id => ipcRenderer.invoke(IPC.historyDelete, id) as Promise<HistoryConversation[]>,
  listApiKeys: () => ipcRenderer.invoke(IPC.apiKeysList) as Promise<ApiKeyEntry[]>,
  saveApiKeys: entries => ipcRenderer.invoke(IPC.apiKeysSave, entries) as Promise<AppInfo>,
  restoreDefaultApiKeys: () => ipcRenderer.invoke(IPC.apiKeysRestoreDefault) as Promise<AppInfo>,
  openProvidersFile: () => ipcRenderer.invoke(IPC.providersOpen) as Promise<{ ok: boolean; path: string; error?: string }>,
  listCustomProviders: () => ipcRenderer.invoke(IPC.providersList) as Promise<CustomProviderView[]>,
  updateCustomProviderKey: (id, apiKey) =>
    ipcRenderer.invoke(IPC.providerKeyUpdate, id, apiKey) as Promise<{ ok: boolean; error?: string }>,
  updateCustomProviderPool: (id, apiKeys) =>
    ipcRenderer.invoke(IPC.providerPoolUpdate, id, apiKeys) as Promise<{ ok: boolean; error?: string }>,
  testCustomProviderPool: (id, apiKeys, options) =>
    ipcRenderer.invoke(IPC.providerPoolTest, id, apiKeys, options) as Promise<{
      ok: boolean;
      validIndexes: number[];
      invalid: Array<{ index: number; status: number }>;
      error?: string;
    }>,
  testEchoModels: keys =>
    ipcRenderer.invoke(IPC.echoModelsTest, keys) as Promise<ProviderModelsTestResponse>,
  testCustomProviderModels: (id, options) =>
    ipcRenderer.invoke(IPC.providerModelsTest, id, options) as Promise<ProviderModelsTestResponse>,
  cancelCustomProviderModelsTest: id =>
    ipcRenderer.invoke(IPC.providerModelsCancel, id) as Promise<{ ok: boolean; error?: string }>,
  listCustomProviderBackups: () =>
    ipcRenderer.invoke(IPC.providerBackupList) as Promise<ProviderBackupView[]>,
  restoreCustomProviderBackup: name =>
    ipcRenderer.invoke(IPC.providerBackupRestore, name) as Promise<{
      ok: boolean;
      path?: string;
      backup?: string;
      error?: string;
    }>,
  removeCustomProvider: id =>
    ipcRenderer.invoke(IPC.providerRemove, id) as Promise<{ ok: boolean; error?: string }>,
  setVoiceModel: model => ipcRenderer.invoke(IPC.voiceModelSet, model) as Promise<AppInfo>,
  transcribeAudio: request =>
    ipcRenderer.invoke(IPC.transcribeAudio, request) as Promise<TranscriptionResult>,
  getLearnedMemory: () => ipcRenderer.invoke(IPC.memoryGet) as Promise<LearnedMemoryView>,
  upsertLearnedMemory: (category, text) =>
    ipcRenderer.invoke(IPC.memoryUpsert, category, text) as Promise<LearnedMemoryView>,
  updateLearnedMemory: (category, id, text) =>
    ipcRenderer.invoke(IPC.memoryUpdate, category, id, text) as Promise<LearnedMemoryView>,
  deleteLearnedMemory: (category, id) =>
    ipcRenderer.invoke(IPC.memoryDelete, category, id) as Promise<LearnedMemoryView>,
  clearLearnedMemory: () => ipcRenderer.invoke(IPC.memoryClear) as Promise<LearnedMemoryView>,
  setMemoryAutoLearn: enabled =>
    ipcRenderer.invoke(IPC.memorySetAutoLearn, enabled) as Promise<LearnedMemoryView>,
  listSkills: () => ipcRenderer.invoke(IPC.skillsList) as Promise<SkillsView>,
  createSkill: input => ipcRenderer.invoke(IPC.skillCreate, input) as Promise<SkillsView>,
  toggleSkill: (id, scope, enabled) =>
    ipcRenderer.invoke(IPC.skillToggle, id, scope, enabled) as Promise<SkillsView>,
  importSkillZip: (zipPath, scope) =>
    ipcRenderer.invoke(IPC.skillImportZip, zipPath, scope) as Promise<SkillsView>,
  setSkillsEnabled: enabled =>
    ipcRenderer.invoke(IPC.skillsSetEnabled, enabled) as Promise<SkillsView>,
  analyzeVideo: request =>
    ipcRenderer.invoke(IPC.videoAnalyze, request) as Promise<VideoAnalysis>,
  extractDocument: path =>
    ipcRenderer.invoke(IPC.documentExtract, path) as Promise<DocumentExtractionResult>,
  getPathForFile: file => webUtils.getPathForFile(file as File),
  speakText: request => ipcRenderer.invoke(IPC.speakText, request) as Promise<SpeechResult>,
  openDiscord: () => ipcRenderer.invoke(IPC.openDiscord) as Promise<{ ok: boolean; error?: string }>,
  getPermissions: () => ipcRenderer.invoke(IPC.permissionsGet) as Promise<PermissionState>,
  savePermissions: settings =>
    ipcRenderer.invoke(IPC.permissionsSave, settings) as Promise<PermissionState>,
  restartAsAdmin: () =>
    ipcRenderer.invoke(IPC.permissionsRestartAdmin) as Promise<{ ok: boolean; error?: string }>,
  runElevated: command =>
    ipcRenderer.invoke(IPC.permissionsRunElevated, command) as Promise<CmdResult>,
  checkUpdate: () => ipcRenderer.invoke(IPC.updateCheck) as Promise<AppUpdate | null>,
  dismissUpdate: version => ipcRenderer.invoke(IPC.updateDismiss, version) as Promise<void>,
  installUpdate: () =>
    ipcRenderer.invoke(IPC.updateInstall) as Promise<{ ok: boolean; error?: string }>,
  onPermissionsToggle: callback => on<void>(IPC.eventPermissionsToggle, callback),
  onToken: callback => on<ChatTokenEvent>(IPC.eventToken, callback),
  onAgent: callback => on<ChatAgentEvent>(IPC.eventAgent, callback),
  onDone: callback => on<ChatDone>(IPC.eventDone, callback),
  onError: callback => on<ChatErrorEvent>(IPC.eventError, callback),
  onInfo: callback => on<AppInfo>(IPC.eventInfo, callback),
  onApproval: callback => on<ApprovalRequest>(IPC.eventApproval, callback),
  onNotice: callback => on<ChatNoticeEvent>(IPC.eventNotice, callback),
  onOrchestrator: callback => on<OrchestrationEvent>(IPC.eventOrchestrator, callback),
  onProvidersChanged: callback => on<ProvidersChangedEvent>(IPC.eventProvidersChanged, callback),
  onProviderModelsProgress: callback =>
    on<ProviderModelsProgressEvent>(IPC.eventProviderModelsProgress, callback),
};

contextBridge.exposeInMainWorld('vaktor', api);
