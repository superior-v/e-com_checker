import React, { useState } from 'react';
import Dashboard from './components/Dashboard';
import ComplianceChecker from './components/ComplianceChecker';
import ProductListings from './components/ProductListings';
import Reports from './components/Reports';
import OCRScanner from './components/OCRScanner';
import Header from './components/Header';
import Sidebar from './components/Sidebar';

function App() {
  const [activeView, setActiveView] = useState('dashboard');

  const renderActiveView = () => {
    switch (activeView) {
      case 'dashboard':
        return <Dashboard />;
      case 'checker':
        return <ComplianceChecker />;
      case 'products':
        return <ProductListings />;
      case 'ocr':
        return <OCRScanner />;
      case 'reports':
        return <Reports />;
      default:
        return <Dashboard />;
    }
  };

  return (
    <div className="min-h-screen bg-gray-50">
      <Header />
      <div className="flex">
        <Sidebar activeView={activeView} onViewChange={setActiveView} />
        <main className="flex-1 p-6">
          {renderActiveView()}
        </main>
      </div>
    </div>
  );
}

export default App;