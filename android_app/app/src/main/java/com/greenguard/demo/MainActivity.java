package com.greenguard.demo;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.*;
import androidx.webkit.WebViewAssetLoader;
import androidx.webkit.WebViewClientCompat;
import android.widget.Toast;

public class MainActivity extends Activity {
  private ValueCallback<Uri[]> fileCallback;
  private PermissionRequest pendingPermission;
  @Override public void onCreate(Bundle state) {
    super.onCreate(state);
    WebView view = new WebView(this);
    setContentView(view);
    WebSettings s = view.getSettings();
    s.setJavaScriptEnabled(true);
    s.setDomStorageEnabled(true);
    s.setAllowFileAccess(false);
    s.setAllowContentAccess(true);
    s.setMediaPlaybackRequiresUserGesture(true);
    WebViewAssetLoader loader = new WebViewAssetLoader.Builder().addPathHandler("/assets/", new WebViewAssetLoader.AssetsPathHandler(this)).build();
    view.setWebViewClient(new WebViewClientCompat() {
      @Override public WebResourceResponse shouldInterceptRequest(WebView w, WebResourceRequest r) {
        WebResourceResponse response = loader.shouldInterceptRequest(r.getUrl());
        String path = r.getUrl().getPath();
        if(response != null && path != null && path.endsWith(".mjs")) response.setMimeType("text/javascript");
        return response;
      }
      @Override public boolean shouldOverrideUrlLoading(WebView w, WebResourceRequest r) { return !r.getUrl().getHost().equals("appassets.androidplatform.net"); }
    });
    view.setWebChromeClient(new WebChromeClient() {
      @Override public boolean onShowFileChooser(WebView w, ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (fileCallback != null) fileCallback.onReceiveValue(null);
        fileCallback = callback;
        try { startActivityForResult(params.createIntent(), 12); } catch(Exception e) { fileCallback.onReceiveValue(null); fileCallback=null; return false; }
        return true;
      }
      @Override public void onPermissionRequest(PermissionRequest request) {
        runOnUiThread(() -> {
          for(String resource: request.getResources()) if(!resource.equals(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) { request.deny(); return; }
          if(checkSelfPermission(Manifest.permission.CAMERA)==PackageManager.PERMISSION_GRANTED) request.grant(request.getResources());
          else { pendingPermission=request; requestPermissions(new String[]{Manifest.permission.CAMERA}, 13); }
        });
      }
      @Override public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
        // Explicitly unavailable in this demo wrapper; the user can still save notes.
        callback.invoke(origin, false, false);
      }
    });
    Toast.makeText(this,"Demo build: rover Bluetooth is not supported in this app.",Toast.LENGTH_LONG).show();
    view.loadUrl("https://appassets.androidplatform.net/assets/index.html");
  }
  @Override protected void onActivityResult(int request, int result, Intent data) {
    super.onActivityResult(request,result,data);
    if(request==12 && fileCallback!=null) { fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result,data)); fileCallback=null; }
  }
  @Override public void onRequestPermissionsResult(int request,String[] permissions,int[] results) {
    super.onRequestPermissionsResult(request,permissions,results);
    if(request==13 && pendingPermission!=null) {
      if(results.length>0 && results[0]==PackageManager.PERMISSION_GRANTED) pendingPermission.grant(pendingPermission.getResources());
      else pendingPermission.deny();
      pendingPermission=null;
    }
  }
}
