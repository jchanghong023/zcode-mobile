import { lazy } from "react";

// SettingsPage 体量大（设置表单/文件树/远程连接表单等），静态 import 会连依赖一起
// 拉进主 chunk。Root 桌面设置页与 WorkspaceSettingsLayer 两个渲染入口必须共用同一个
// lazy 实例：任何一处退回静态 import 都会让整页回到首屏主包；占位由各入口的 Suspense 提供。
export const LazySettingsPage = lazy(() =>
  import("@/SettingsPage.js").then((module) => ({ default: module.SettingsPage })),
);
