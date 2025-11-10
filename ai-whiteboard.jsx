import React, { useState, useEffect, useRef, useLayoutEffect } from 'react';
import { initializeApp } from "firebase/app";
import { 
  getAuth, 
  signInAnonymously, 
  onAuthStateChanged,
  signInWithCustomToken
} from "firebase/auth";
import { 
  getFirestore, 
  collection, 
  addDoc, 
  onSnapshot, 
  query, 
  doc,
  deleteDoc,
  getDocs // <-- IMPORTED getDocs
} from "firebase/firestore";

// --- START: Firebase Configuration ---
// These global variables are provided by the environment
// @ts-ignore
const firebaseConfig = typeof __firebase_config !== 'undefined' ? JSON.parse(__firebase_config) : {};
// @ts-ignore
const appId = typeof __app_id !== 'undefined' ? __app_id : 'default-app-id';
// @ts-ignore
const initialAuthToken = typeof __initial_auth_token !== 'undefined' ? __initial_auth_token : undefined;

let db, auth;
if (Object.keys(firebaseConfig).length > 0) {
  const app = initializeApp(firebaseConfig);
  db = getFirestore(app);
  auth = getAuth(app);
} else {
  console.warn("Firebase config is missing.");
}
// --- END: Firebase Configuration ---

// --- START: Gemini API Configuration ---
const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict`;
const GEMINI_API_KEY = ""; // Leave as empty string
// --- END: Gemini API Configuration ---


/**
 * Calls the Imagen API to generate an image.
 */
const generateAiImage = async (prompt) => {
  const payload = { 
    instances: { prompt: prompt }, 
    parameters: { "sampleCount": 1 } 
  };
  const apiUrl = `${GEMINI_API_URL}?key=${GEMINI_API_KEY}`;
  
  // Exponential backoff retry
  let retries = 3;
  let delay = 1000;
  while (retries > 0) {
    try {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const result = await response.json();
      
      if (result.predictions && result.predictions.length > 0 && result.predictions[0].bytesBase64Encoded) {
        return `data:image/png;base64,${result.predictions[0].bytesBase64Encoded}`;
      } else {
        throw new Error("No image data in response.");
      }
    } catch (error) {
      console.warn(`API call failed, retrying in ${delay}ms...`, error);
      retries--;
      if (retries === 0) throw error;
      await new Promise(resolve => setTimeout(resolve, delay));
      delay *= 2;
    }
  }
  throw new Error("Failed to generate image after retries.");
};

/**
 * --- NEW FUNCTION ---
 * Resizes a base64 image to fit within max dimensions and compresses it.
 * This is crucial to avoid Firestore's 1MB field size limit.
 * @param {string} base64Str - The original base64 image string.
 * @param {number} maxWidth - The maximum width.
 * @param {number} maxHeight - The maximum height.
 * @param {number} quality - The JPEG quality (0 to 1).
 * @returns {Promise<{resizedSrc: string, resizedWidth: number, resizedHeight: number}>}
 */
const resizeImage = (base64Str, maxWidth = 800, maxHeight = 800, quality = 0.7) => {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.src = base64Str;
    img.onload = () => {
      let width = img.width;
      let height = img.height;

      // Calculate new dimensions while maintaining aspect ratio
      if (width > height) {
        if (width > maxWidth) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        }
      } else {
        if (height > maxHeight) {
          width = Math.round((width * maxHeight) / height);
          height = maxHeight;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        return reject(new Error("Failed to get canvas context"));
      }
      
      // Draw image on canvas
      ctx.drawImage(img, 0, 0, width, height);
      
      // Get new base64 string as compressed JPEG
      const resizedSrc = canvas.toDataURL('image/jpeg', quality);
      resolve({ resizedSrc, resizedWidth: width, resizedHeight: height });
    };
    img.onerror = (error) => {
      reject(new Error("Image failed to load for resizing."));
    };
  });
};


/**
 * Gets the Firestore collection path for board elements.
 */
const getElementsCollection = (userId) => {
  if (!db || !userId) return null;
  return collection(db, `artifacts/${appId}/public/data/whiteboard-elements`);
};

/**
 * Main Whiteboard Component
 */
const Whiteboard = ({ userId, elements, setElements, tool }) => {
  const canvasRef = useRef(null);
  const [drawing, setDrawing] = useState(false);
  const [currentPath, setCurrentPath] = useState([]); // Array of {x, y}

  const getCanvas = () => canvasRef.current;
  const getContext = () => canvasRef.current?.getContext("2d");

  // Redraw canvas whenever elements change
  useLayoutEffect(() => {
    const canvas = getCanvas();
    const ctx = getContext();
    if (!canvas || !ctx) return;

    // Clear canvas
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Draw all elements from Firestore
    elements.forEach(element => {
      ctx.strokeStyle = element.color;
      ctx.lineWidth = element.size;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      if (element.type === 'stroke' && element.path.length > 0) {
        ctx.beginPath();
        ctx.moveTo(element.path[0].x, element.path[0].y);
        element.path.forEach(point => {
          ctx.lineTo(point.x, point.y);
        });
        ctx.stroke();
      } else if (element.type === 'image' && element.src) {
        const img = new Image();
        img.src = element.src;
        img.onload = () => {
          // Check if image is loaded, if not, redraw when it is
          ctx.drawImage(img, element.x, element.y, element.width, element.height);
        };
        if (img.complete) {
           ctx.drawImage(img, element.x, element.y, element.width, element.height);
        }
      }
    });

    // Draw the current path being drawn by the user
    if (currentPath.length > 0) {
      ctx.strokeStyle = tool.color;
      ctx.lineWidth = tool.size;
      ctx.beginPath();
      ctx.moveTo(currentPath[0].x, currentPath[0].y);
      currentPath.forEach(point => ctx.lineTo(point.x, point.y));
      ctx.stroke();
    }
  }, [elements, currentPath, tool.color, tool.size]);

  // Handle window resizing
  useEffect(() => {
    const canvas = getCanvas();
    if (!canvas) return;
    const resizeCanvas = () => {
      canvas.width = canvas.parentElement.clientWidth;
      canvas.height = canvas.parentElement.clientHeight;
      // Force redraw on resize
      setElements(els => [...els]); 
    };
    resizeCanvas();
    window.addEventListener("resize", resizeCanvas);
    return () => window.removeEventListener("resize", resizeCanvas);
  }, [setElements]);

  const getMousePos = (e) => {
    const canvas = getCanvas();
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top
    };
  };

  const startDrawing = (e) => {
    if (tool.type !== 'pencil') return;
    const { x, y } = getMousePos(e);
    setDrawing(true);
    setCurrentPath([{ x, y }]);
  };

  const draw = (e) => {
    if (!drawing || tool.type !== 'pencil') return;
    const { x, y } = getMousePos(e);
    setCurrentPath(prev => [...prev, { x, y }]);
  };

  const stopDrawing = async () => {
    if (!drawing || tool.type !== 'pencil') return;
    setDrawing(false);
    
    // Save the completed path to Firestore
    const elementsCollection = getElementsCollection(userId);
    if (elementsCollection && currentPath.length > 1) {
      try {
        await addDoc(elementsCollection, {
          type: "stroke",
          color: tool.color,
          size: tool.size,
          path: currentPath,
          createdAt: new Date().toISOString()
        });
      } catch (error) {
        console.error("Error saving stroke:", error);
      }
    }
    setCurrentPath([]); // Clear the temporary path
  };

  return (
    <canvas
      ref={canvasRef}
      onMouseDown={startDrawing}
      onMouseMove={draw}
      onMouseUp={stopDrawing}
      onMouseOut={stopDrawing}
      className="w-full h-full bg-white"
    />
  );
};

/**
 * Toolbar Component
 */
// <-- ADDED aiPrompt and setAiPrompt props
const Toolbar = ({ tool, setTool, onClear, onGenerate, loading, aiPrompt, setAiPrompt }) => {
  return (
    <div className="absolute top-4 left-1/2 -translate-x-1/2 bg-white rounded-lg shadow-xl p-3 flex items-center space-x-3 z-10 border border-gray-200">
      <h1 className="text-xl font-bold text-gray-700 mr-2">AI Whiteboard</h1>
      
      <button 
        onClick={() => setTool(t => ({ ...t, type: 'pencil' }))} 
        className={`p-2 rounded-md ${tool.type === 'pencil' ? 'bg-blue-100 text-blue-600' : 'hover:bg-gray-100'}`}
        title="Pencil"
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>
      </button>

      <input 
        type="color" 
        value={tool.color} 
        onChange={(e) => setTool(t => ({ ...t, color: e.target.value }))}
        className="w-8 h-8 rounded-md cursor-pointer border-none"
        title="Stroke Color"
      />

      <select 
        value={tool.size} 
        onChange={(e) => setTool(t => ({ ...t, size: Number(e.target.value) }))}
        className="p-1 rounded-md border border-gray-300 focus:outline-none"
        title="Stroke Size"
      >
        <option value={2}>Small</option>
        <option value={5}>Medium</option>
        <option value={10}>Large</option>
        <option value={20}>Extra Large</option>
      </select>

      {/* --- NEW INPUT FIELD FOR AI PROMPT --- */}
      <input
        type="text"
        value={aiPrompt}
        onChange={(e) => setAiPrompt(e.target.value)}
        placeholder="e.g., 'A blue car'"
        className="px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-purple-400"
        onKeyDown={(e) => { if (e.key === 'Enter') onGenerate(); }}
      />

      <button 
        onClick={onGenerate} 
        disabled={loading || !aiPrompt.trim()} // <-- Disable if no prompt
        className="p-2 rounded-md bg-gradient-to-r from-purple-500 to-pink-500 text-white hover:from-purple-600 hover:to-pink-600 shadow-md disabled:opacity-50 flex items-center"
        title="Generate AI Image"
      >
        {loading ? (
          <svg className="animate-spin h-5 w-5" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
          </svg>
        ) : (
          <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3c-1.4 0-2.5 1-3.4 2.4C7.8 7 7 8.7 7 10c0 1.3.8 3 2.6 4.6.4.4.8.8 1.4 1.4.6-.6 1-1 1.4-1.4C16.2 13 17 11.3 17 10c0-1.3-.8-3-1.6-4.6C14.5 4 13.4 3 12 3z"/><path d="M12 17.6c-2.2.3-4.2 1.6-5.2 3.4"/><path d="M12 17.6c2.2.3 4.2 1.6 5.2 3.4"/></svg>
        )}
        <span className="ml-2">Generate</span>
      </button>

      <button 
        onClick={onClear} 
        className="p-2 rounded-md bg-red-500 text-white hover:bg-red-600 shadow-md"
        title="Clear Board"
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
      </button>
    </div>
  );
};

/**
 * Main App Component
 */
export default function App() {
  const [userId, setUserId] = useState(null);
  const [elements, setElements] = useState([]); // All elements (strokes, images)
  const [tool, setTool] = useState({ type: 'pencil', color: '#000000', size: 5 });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [aiPrompt, setAiPrompt] = useState(""); // <-- NEW STATE FOR AI PROMPT

  // 1. Handle Firebase Auth
  useEffect(() => {
    if (!auth) {
      console.error("Auth is not initialized.");
      setError("Firebase connection failed. Please refresh.");
      return;
    }
    
    onAuthStateChanged(auth, (user) => {
      if (user) {
        setUserId(user.uid);
      } else {
        // No user, sign in anonymously
        const signIn = async () => {
          try {
            if (initialAuthToken) {
              await signInWithCustomToken(auth, initialAuthToken);
            } else {
              await signInAnonymously(auth);
            }
          } catch (error) {
            console.error("Anonymous sign-in failed:", error);
            setError("Authentication failed.");
          }
        };
        signIn();
      }
    });
  }, []);

  // 2. Listen for real-time changes to board elements
  useEffect(() => {
    if (!userId || !db) return;

    const elementsCollection = getElementsCollection(userId);
    if (!elementsCollection) return;

    // The 'onSnapshot' function listens for real-time updates
    const q = query(elementsCollection);
    const unsubscribe = onSnapshot(q, (querySnapshot) => {
      const newElements = [];
      querySnapshot.forEach((doc) => {
        newElements.push({ id: doc.id, ...doc.data() });
      });
      // Sort elements by creation time to ensure correct draw order
      newElements.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      setElements(newElements);
    }, (error) => {
      console.error("Error listening to elements:", error);
      setError("Could not load whiteboard. Please refresh.");
    });

    // Cleanup listener on component unmount
    return () => unsubscribe();
  }, [userId]);

  // 3. Handle Clear Board - REFACTORED
  const handleClearBoard = async () => {
    if (!userId) return;
    // --- REMOVED window.confirm for the same reason as window.prompt ---
    // A simple console log for now, but ideally this would be a custom modal
    console.log("Clear board action triggered. Skipping confirmation.");
    
    const elementsCollection = getElementsCollection(userId);
    if (!elementsCollection) return;

    // Delete all documents in the collection
    setLoading(true);
    try {
      const q = query(elementsCollection);
      // --- USE getDocs for a one-time fetch ---
      const querySnapshot = await getDocs(q); 
      const deletePromises = [];
      querySnapshot.forEach((doc) => {
        // --- Collect all delete promises ---
        deletePromises.push(deleteDoc(doc.ref));
      });
      // --- Wait for all deletions to complete ---
      await Promise.all(deletePromises);
      
      setElements([]); // Clear local state
    } catch (error) {
      console.error("Error clearing board:", error);
      setError("Failed to clear board.");
    } finally {
      setLoading(false);
    }
  };

  // 4. Handle AI Image Generation - REFACTORED
  const handleGenerateImage = async () => {
    // --- REMOVED window.prompt ---
    const prompt = aiPrompt.trim(); 
    if (!prompt || !userId) return;

    setLoading(true);
    setError(null);
    try {
      // --- Get original image ---
      const imageUrl = await generateAiImage(prompt);
      
      // --- NEW: Resize the image before saving ---
      const { resizedSrc, resizedWidth, resizedHeight } = await resizeImage(imageUrl);

      // Save the new *resized* image to Firestore
      const elementsCollection = getElementsCollection(userId);
      if (elementsCollection) {
        await addDoc(elementsCollection, {
          type: "image",
          src: resizedSrc,       
          x: 50,
          y: 50,
          width: resizedWidth,   
          height: resizedHeight, 
          createdAt: new Date().toISOString()
        });
      }
      setAiPrompt(""); // <-- Clear prompt on success
    } catch (error) {
      console.error("Error generating image:", error);
      setError("Failed to generate AI image. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="relative w-screen h-screen bg-gray-200">
      <Toolbar 
        tool={tool} 
        setTool={setTool} 
        onClear={handleClearBoard}
        onGenerate={handleGenerateImage}
        loading={loading}
        aiPrompt={aiPrompt}       // <-- Pass state
        setAiPrompt={setAiPrompt} // <-- Pass setter
      />
      
      <Whiteboard 
        userId={userId} 
        elements={elements} 
        setElements={setElements} 
        tool={tool} 
      />

      {error && (
        <div className="absolute bottom-4 left-4 bg-red-100 border border-red-400 text-red-700 px-4 py-3 rounded-lg shadow-md z-20">
          <strong className="font-bold">Error: </strong>
          <span className="block sm:inline">{error}</span>
        </div>
      )}
      
      {!userId && (
        <div className="absolute inset-0 bg-white bg-opacity-80 flex items-center justify-center z-50">
          <div className="text-xl font-semibold">Connecting to board...</div>
        </div>
      )}
    </div>
  );
}